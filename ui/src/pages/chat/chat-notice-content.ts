import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  readSubagentCompletions,
  subagentCompletionMessage,
} from "../../../../src/shared/subagent-completion.js";
import { t } from "../../i18n/index.ts";
import { registerChatNoticeContentEnglish } from "../../i18n/locales/en-chat-notice-content.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";
import type { ChatGuardianNotice, ChatItem } from "../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { safeNormalizeMessage } from "./chat-turn-boundary.ts";
import { recoveredCommandOutputMarkdown } from "./recovered-command-output.ts";

registerChatNoticeContentEnglish();
registerChatToolLabelsEnglish();

type Notice = Omit<Extract<ChatItem, { kind: "notice" }>, "kind" | "key" | "timestamp">;

function failure(text: string, description: string): Notice {
  return { failure: true, text, description };
}

export function automationAlert(text: string, jobId?: unknown): Notice {
  const [headline = "", ...details] = text.split("\n");
  const first = headline.replace(/^⚠️\s*/u, "");
  const match =
    /^Automation ["“](.+?)["”] ((?:failed|skipped|couldn’t complete|was auto-disabled|is paused|finished|delivery failed|did not start|could not run)\b.*)$/u.exec(
      first,
    );
  if (!match) {
    return { text };
  }
  const [, label, outcome = ""] = match;
  const named = label && label !== jobId && !text.includes("automations enable " + label);
  const name = named
    ? t("chat.systemNotice.automationName", { name: label })
    : t("chat.systemNotice.automation");
  const deliveryFailure = details.find((line) => line === "The failure alert couldn't be sent.");
  if (outcome.startsWith("couldn’t complete these checks:")) {
    return failure(
      t("chat.systemNotice.automationIncomplete", { name }),
      t("chat.systemNotice.incomplete"),
    );
  }
  if (outcome.startsWith("was auto-disabled") || outcome.startsWith("is paused because")) {
    return failure(
      t("chat.systemNotice.paused", { name }),
      t(
        outcome.startsWith("was auto-disabled")
          ? "chat.systemNotice.fixSchedule"
          : "chat.systemNotice.restoreChat",
      ),
    );
  }
  if (
    outcome.startsWith("finished, but OpenClaw couldn’t deliver the result.") ||
    outcome === "delivery failed"
  ) {
    const description = t("chat.systemNotice.noDelivery");
    return failure(
      t("chat.systemNotice.deliveryFailed", { name }),
      deliveryFailure ? `${description} ${deliveryFailure}` : description,
    );
  }
  if (outcome.startsWith("did not start:")) {
    return failure(
      t("chat.systemNotice.notStarted", { name }),
      t("chat.systemNotice.reviewAutomation"),
    );
  }
  const signIn = outcome.startsWith("could not run: no account is signed in");
  if (!signIn && !/^(?:failed|skipped)\b/u.test(outcome)) {
    return { text };
  }
  const title = signIn
    ? t("chat.systemNotice.notStarted", { name })
    : named
      ? first
      : t(
          outcome.startsWith("skipped")
            ? "chat.systemNotice.automationSkipped"
            : "chat.systemNotice.automationFailed",
        );
  const guidance = new Set<string>();
  if (signIn) {
    guidance.add(t("chat.systemNotice.modelSignIn"));
  }
  for (const line of details) {
    if (line === deliveryFailure) {
      continue;
    }
    if (/^(?:Cause|Last error|Skip reason|Run started):/u.test(line)) {
      continue;
    }
    if (
      line.includes("couldn’t sign in") ||
      line.includes("under Models") ||
      line.includes("needs a new login")
    ) {
      guidance.add(t("chat.systemNotice.modelSignIn"));
    } else if (line.startsWith("OpenClaw couldn't confirm whether a message")) {
      guidance.add(t("chat.systemNotice.checkDelivery"));
    } else if (line.startsWith("This run sent a message")) {
      guidance.add(t("chat.systemNotice.alreadyDelivered"));
    } else if (line && !/\bGateway\b|\bopenclaw |\/login |\bAPI key\b/u.test(line)) {
      guidance.add(line);
    }
  }
  const description = [...guidance].join(" ") || t("chat.systemNotice.reviewAutomation");
  return failure(title, deliveryFailure ? `${description} ${deliveryFailure}` : description);
}

function skippedFileNames(text: string) {
  const paths = text.split("\n\n")[1]?.split("\n");
  if (!paths) {
    return undefined;
  }
  const files = paths.map((line) => {
    const entry = line.replace(/^- /u, "");
    const decoded = safeParseJson(entry);
    const path = (typeof decoded === "string" ? decoded : entry).replace(/[\r\n]/gu, " ");
    return { path, name: path.split("/").at(-1) || path };
  });
  const byName = Map.groupBy(files, (file) => file.name);
  return files.map(({ path, name }) => (byName.get(name)?.length === 1 ? name : path)).join("\n");
}

export function customNotice(raw: Record<string, unknown>, text: string, key: unknown): Notice {
  const details = asRecord(raw.details);
  const recoveredOutput = recoveredCommandOutputMarkdown(raw.customType, text);
  if (recoveredOutput !== undefined) {
    return {
      icon: "terminal",
      label: t("chat.systemNotice.recoveredOutput"),
      text: recoveredOutput,
      collapsedBody: true,
    };
  }
  switch (raw.customType) {
    case "session-snooze-failed":
      return details?.outcome === "failed" || text.startsWith("The requested snooze time")
        ? failure(t("chat.systemNotice.snooze"), t("chat.systemNotice.snoozeAgain"))
        : { text: t("chat.systemNotice.checkSnooze") };
    case "session-archive-failed":
      return details?.outcome === "failed" || text.startsWith("This session wasn’t archived")
        ? failure(t("chat.systemNotice.archive"), t("chat.systemNotice.snoozeAgain"))
        : { text: t("chat.systemNotice.checkArchive") };
    case "cloud-workspace-history-note":
      if (text.startsWith("These files exceed ")) {
        return {
          ...failure(t("chat.systemNotice.files"), t("chat.systemNotice.download")),
          files: skippedFileNames(text),
        };
      }
      if (text.startsWith("Cloud worker commits were not adopted")) {
        return { text: t("chat.systemNotice.commits") };
      }
      break;
    case "subagent-completion-notice": {
      const helperSessionKey = details?.childSessionKey;
      return {
        text: isWaitingUpdate(details, text)
          ? t("chat.systemNotice.taskWaiting")
          : t("chat.toolCards.agentsUpdated", { names: t("chat.toolCards.completionAgent") }),
        ...(typeof helperSessionKey === "string" &&
        parseAgentSessionKey(helperSessionKey) &&
        isSubagentSessionKey(helperSessionKey)
          ? { helperSessionKey }
          : {}),
      };
    }
    case "openclaw.access-program-fallback": {
      const level =
        typeof details?.program === "string"
          ? details.program.replace(/^daybreak_/u, "")
          : /falling back to `([^`]+)`/u.exec(text)?.[1];
      if (level) {
        return { text: t("chat.systemNotice.accessChanged", { level }) };
      }
      break;
    }
    case "openclaw.system-note":
      if (
        details?.source === "prompt-image-hydration" ||
        /^System note: \d+ image attachments? could not be loaded/u.test(text)
      ) {
        return failure(t("chat.systemNotice.images"), t("chat.systemNotice.resendImages"));
      }
      if (
        (typeof key === "string" && key.startsWith("codex-undelivered:")) ||
        text.startsWith("A Codex subagent finished with status ")
      ) {
        return failure(t("chat.systemNotice.helperResult"), t("chat.systemNotice.openHelper"));
      }
      if (
        details?.source === "restart-completion-refused" ||
        /^(?:OpenClaw|I) did not deliver a background task's result/u.test(text)
      ) {
        return failure(
          t("chat.systemNotice.backgroundResult"),
          t(
            text.includes("sign-in")
              ? "chat.systemNotice.requestAgain"
              : "chat.systemNotice.restoreAccess",
          ),
        );
      }
      if (text.startsWith("System note: model ") && text.includes("reverted to ")) {
        return { text: t("chat.systemNotice.modelReverted") };
      }
      return { text: text.replace(/^System note: /u, "") };
  }
  return { text };
}

function isWaitingUpdate(details: Record<string, unknown> | null, text: string) {
  return details?.waiting ?? / needs? your input\. (?:Its|Their) /u.test(text);
}

export function savedSubagentUpdate(
  item: Extract<ChatItem, { kind: "message" }>,
): ChatItem | undefined {
  const details = asRecord(asRecord(item.message)?.details);
  if (isWaitingUpdate(details, extractTextCached(item.message) ?? "")) {
    return undefined;
  }
  const saved = readSubagentCompletions(details?.completions);
  const completions = saved.length
    ? saved
    : readSubagentCompletions([
        { runId: item.key, sessionKey: details?.childSessionKey, outcome: "update" },
      ]);
  return completions.length
    ? {
        ...item,
        message: { ...subagentCompletionMessage(item.message, completions), savedUpdate: true },
      }
    : undefined;
}

export function subagentDeliveryFailure(
  item: Extract<ChatItem, { kind: "message" }>,
  showToolCalls: boolean,
): ChatItem {
  const title = t("chat.toolCards.subagentResultDeliveryFailed");
  const error = extractTextCached(item.message) ?? "";
  return showToolCalls
    ? {
        ...item,
        message: {
          ...asRecord(item.message),
          content: [],
          activity: [
            {
              itemId: item.key,
              kind: "subagent-delivery",
              phase: "end",
              status: "failed",
              title,
              error,
            },
          ],
        },
      }
    : {
        kind: "notice",
        key: item.key,
        text: error,
        label: title,
        icon: "bot",
        collapsedBody: true,
        systemEvent: "info",
        timestamp: safeNormalizeMessage(item.message)?.timestamp ?? 0,
      };
}

export function buildGuardianNoticeItem(
  notice: ChatGuardianNotice,
): Extract<ChatItem, { kind: "notice" }> {
  const action = notice.command ?? t("chat.systemNotice.guardian.requestedAction");
  const item = {
    kind: "notice" as const,
    key: notice.key,
    icon: "shieldCheck" as const,
    timestamp: notice.timestamp,
  };
  if (notice.permissionMissing) {
    return { ...item, text: "", permissionMissing: notice.permissionMissing };
  }
  if (notice.source === "webchat") {
    return { ...item, icon: "brain", text: notice.message ?? "" };
  }
  if (notice.source === "system") {
    return {
      kind: "notice",
      key: notice.key,
      timestamp: notice.timestamp,
      ...liveNotice(notice.message ?? ""),
    };
  }
  if (notice.kind === "approved") {
    return {
      ...item,
      label: t("chat.systemNotice.guardian.approvedSummary", { action }),
      text: "",
    };
  }
  if (notice.kind === "warning") {
    return {
      ...item,
      label: t("chat.systemNotice.guardian.warningLabel"),
      text: notice.message ?? t("chat.systemNotice.guardian.warningFallback"),
      tone: "danger",
    };
  }
  if (notice.kind === "reviewing" || notice.kind === "strict-review-required") {
    return {
      ...item,
      label: t("chat.systemNotice.guardian.strictReviewRequiredLabel"),
      text: t("chat.systemNotice.guardian.strictReviewRequiredSummary"),
      tone: "danger",
    };
  }
  return {
    ...item,
    label: t("chat.systemNotice.guardian.deniedLabel"),
    text: t("chat.systemNotice.guardian.deniedSummary", {
      action,
      risk: notice.riskLevel ?? t("chat.systemNotice.guardian.unknownRisk"),
      rationale: notice.rationale ?? t("chat.systemNotice.guardian.noRationale"),
    }),
    tone: "danger",
  };
}

export function liveNotice(text: string): Notice {
  if (text.includes("Continuing with bounded recent context.")) {
    return {
      label: t("chat.systemNotice.recentLabel"),
      text: t("chat.systemNotice.recent"),
      icon: "brain",
      collapsedBody: true,
    };
  }
  if (text.startsWith("MCP tools are temporarily unavailable:")) {
    return text.includes("shutdown")
      ? failure(t("chat.systemNotice.tools"), t("chat.systemNotice.askAdmin"))
      : { text: t("chat.systemNotice.busy") };
  }
  if (
    text.startsWith("A separate read-only check confirmed") ||
    text.startsWith("A separate check confirmed that Codex cannot start its workspace")
  ) {
    return failure(
      t(text.includes("read-only") ? "chat.systemNotice.readFiles" : "chat.systemNotice.workspace"),
      t("chat.systemNotice.askAdmin"),
    );
  }
  if (text.startsWith("Ignoring unknown ") && text.includes("enterprise-managed requirements")) {
    return { text: t("chat.systemNotice.managedRules") };
  }
  if (text.startsWith("Custom execution rules were not applied")) {
    return { text: t("chat.systemNotice.rules") };
  }
  return { text };
}

export function restartNotice(text: string): Notice | undefined {
  if (text.startsWith("Update failed.") || text.startsWith("Gateway restart update error")) {
    return failure(t("chat.systemNotice.updateFailed"), t("chat.systemNotice.askAdmin"));
  }
  if (/^Gateway restart(?: [\w-]+)? error\b/u.test(text)) {
    return failure(t("chat.systemNotice.restartFailed"), t("chat.systemNotice.askAdmin"));
  }
  if (text.startsWith("Gateway restart required")) {
    return { text: t("chat.systemNotice.restartRequired") };
  }
  const note = text
    .split(/\n(?:Reason:|Run .*openclaw |Recommended follow-up: run )/u)[0]
    ?.replace(/^Gateway restart(?: config-(?:apply|patch))? ok(?: \(.*\))?(?:\n|$)/u, "")
    .trim();
  return note && note !== "Gateway restarted. The conversation has been restored."
    ? { text: note }
    : undefined;
}

export function eventNotice(
  source: string | undefined,
  text: string,
  itemId: string,
): Notice | { activity: AgentActivityItem } | undefined {
  switch (source ?? "") {
    case "cron":
      return /^script job .+ completed$/u.test(text) ? undefined : { text };
    case "cron_failure_repair":
    case "plugin-command-schedule":
      return undefined;
    case "restart-sentinel":
      return restartNotice(text);
    case "claude_cli_task_notification": {
      const status = /<status>(.*?)<\/status>/u.exec(text)?.[1];
      if (status === "failed" || status === "error") {
        return failure(t("chat.systemNotice.taskFailed"), t("chat.systemNotice.taskRetry"));
      }
      const summary = /<summary>([^<]+)<\/summary>/u.exec(text)?.[1]?.trim();
      if (status === "waiting" || status === "needs_input") {
        return { text: summary || t("chat.systemNotice.taskInput") };
      }
      return summary && !/\b(?:finished|completed)(?: successfully)?\.?$/iu.test(summary)
        ? { text: summary }
        : undefined;
    }
    case "hook": {
      const failed = /^Hook (.+) \((?:error|skipped)\):/u.exec(text);
      if (failed) {
        return failure(
          t("chat.systemNotice.hookFailed", { name: failed[1]! }),
          t("chat.systemNotice.checkService"),
        );
      }
      if (/^(?:ping|wake|heartbeat)$/iu.test(text)) {
        return undefined;
      }
      break;
    }
    case "plugin":
      if (
        text.startsWith("Browser sign-in returned tab {") ||
        text.startsWith("Browser sign-in completed. The user handed back tab {") ||
        text.startsWith("Browser sign-in cancelled for {") ||
        /^(?:Slack (?:presence event|interaction):|Discord online-presence event:|PR preparation result:)/u.test(
          text,
        ) ||
        text.endsWith(" finished syncing its schedule.")
      ) {
        return undefined;
      }
      if (text.startsWith("Reef message ") && text.includes("has not been confirmed delivered")) {
        return { text: t("chat.systemNotice.delayed") };
      }
      break;
    case "device":
      if (/^Notification (?:posted|removed) \(node=/u.test(text)) {
        return undefined;
      }
      break;
    case "node":
      if (text.startsWith("Exec started (node=") || text.startsWith("Exec finished (node=")) {
        return /^Exec finished \(node=.*?, (?:timeout|code -?[1-9]\d*)\)/u.test(text)
          ? failure(t("chat.systemNotice.remote"), t("chat.systemNotice.checkDevice"))
          : undefined;
      }
      break;
    case "task": {
      const snippet = /^(?:\S{1,40}|ACP child): (.+)$/u.exec(text)?.[1];
      if (!snippet) {
        if (/^.{1,40} run failed[.:]/u.test(text)) {
          return failure(t("chat.systemNotice.helperFailed"), t("chat.systemNotice.taskRetry"));
        }
        if (text.includes(" stream relay timed out after ")) {
          return { text: t("chat.systemNotice.updatesStopped") };
        }
        if (text.includes(" session started but no prompt submission")) {
          return { text: t("chat.systemNotice.helperStarting") };
        }
        if (text.includes(" prompt was submitted but no ACP runtime event")) {
          return { text: t("chat.systemNotice.helperWaiting") };
        }
        if (
          text.endsWith(" resumed output.") ||
          text.includes(" has produced no visible output ")
        ) {
          return undefined;
        }
      }
      const done = !snippet && / run completed(?: in \d+s)?\.$/u.test(text);
      return {
        activity: {
          itemId,
          kind: done ? "task" : "helper-update",
          title: t(
            done
              ? "chat.systemNotice.helper"
              : !snippet && text.startsWith("Started ")
                ? "chat.systemNotice.started"
                : "chat.systemNotice.helperUpdate",
          ),
          phase: "end",
          status: "completed",
          ...(snippet ? { progressText: snippet } : {}),
        },
      };
    }
  }
  return { text };
}
