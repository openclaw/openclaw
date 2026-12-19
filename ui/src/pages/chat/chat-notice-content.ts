import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { t } from "../../i18n/index.ts";
import { registerChatNoticeContentEnglish } from "../../i18n/locales/en-chat-notice-content.ts";
import type { ChatItem } from "../../lib/chat/chat-types.ts";

registerChatNoticeContentEnglish();

type Notice = Omit<Extract<ChatItem, { kind: "notice" }>, "kind" | "key" | "timestamp">;

function failure(text: string, description: string, manualRecovery?: true): Notice {
  return { failure: true, text, description, ...(manualRecovery ? { manualRecovery } : {}) };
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
  if (outcome.startsWith("couldn’t complete these checks:")) {
    return failure(
      t("chat.systemNotice.automationIncomplete", { name }),
      t("chat.systemNotice.incomplete"),
      true,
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
      true,
    );
  }
  if (
    outcome.startsWith("finished, but OpenClaw couldn’t deliver the result.") ||
    outcome === "delivery failed"
  ) {
    return failure(
      t("chat.systemNotice.deliveryFailed", { name }),
      t("chat.systemNotice.noDelivery"),
      true,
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
  let manualRecovery = signIn;
  if (signIn) {
    guidance.add(t("chat.systemNotice.modelSignIn"));
  }
  for (const line of details) {
    if (/^(?:Cause|Last error|Skip reason|Run started):/u.test(line)) {
      continue;
    }
    if (
      line.includes("couldn’t sign in") ||
      line.includes("under Models") ||
      line.includes("needs a new login")
    ) {
      guidance.add(t("chat.systemNotice.modelSignIn"));
      manualRecovery = true;
    } else if (line.startsWith("OpenClaw couldn't confirm whether a message")) {
      guidance.add(t("chat.systemNotice.checkDelivery"));
      manualRecovery = true;
    } else if (line.startsWith("This run sent a message")) {
      guidance.add(t("chat.systemNotice.alreadyDelivered"));
      manualRecovery = true;
    } else if (line && !/\bGateway\b|\bopenclaw |\/login |\bAPI key\b/u.test(line)) {
      guidance.add(line);
    }
  }
  return failure(
    title,
    [...guidance].join(" ") || t("chat.systemNotice.reviewAutomation"),
    manualRecovery || undefined,
  );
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
  switch (raw.customType) {
    case "session-snooze-failed":
      return details?.outcome === "failed" || text.startsWith("The requested snooze time")
        ? failure(t("chat.systemNotice.snooze"), t("chat.systemNotice.snoozeAgain"))
        : { text: t("chat.systemNotice.checkSnooze") };
    case "session-archive-failed":
      return { text: t("chat.systemNotice.checkArchive") };
    case "cloud-workspace-history-note":
      if (text.startsWith("These files exceed ")) {
        return {
          ...failure(t("chat.systemNotice.files"), t("chat.systemNotice.download"), true),
          files: skippedFileNames(text),
        };
      }
      if (text.startsWith("Cloud worker commits were not adopted")) {
        return { text: t("chat.systemNotice.commits") };
      }
      break;
    case "subagent-completion-notice": {
      const title = text.split(/\. (?:Its |Their |Send a message)/u)[0] ?? text;
      const waiting = text.includes("your input.");
      return failure(
        title,
        t(waiting ? "chat.systemNotice.continueTask" : "chat.systemNotice.askHelper"),
        waiting ? true : undefined,
      );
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
        return failure(
          t("chat.systemNotice.images"),
          t("chat.systemNotice.resendImages"),
          details?.source === "prompt-image-hydration" ? true : undefined,
        );
      }
      if (
        (typeof key === "string" && key.startsWith("codex-undelivered:")) ||
        text.startsWith("A Codex subagent finished with status ")
      ) {
        return failure(
          t("chat.systemNotice.helperResult"),
          t("chat.systemNotice.openHelper"),
          typeof key === "string" && key.startsWith("codex-undelivered:") ? true : undefined,
        );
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
          details?.source === "restart-completion-refused" && !text.includes("sign-in")
            ? true
            : undefined,
        );
      }
      if (text.startsWith("System note: model ") && text.includes("reverted to ")) {
        return { text: t("chat.systemNotice.modelReverted") };
      }
      return { text: text.replace(/^System note: /u, "") };
  }
  return { text };
}

export function liveNotice(text: string): Notice {
  if (text.includes("Continuing with bounded recent context.")) {
    return { text: t("chat.systemNotice.recent") };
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
