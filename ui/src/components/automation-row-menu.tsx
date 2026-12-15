import { createMemo, createSignal, onSettled } from "solid-js";
import type { CronCompactJob } from "../api/types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { readGatewayOperatorAccess } from "../app/operator-access.ts";
import { registerChatSessionOptionalEnglish } from "../i18n/locales/en-chat-session-optional.ts";
import { patchCronJobDefinition } from "../lib/cron/job-definition.ts";
import { cronRunNotStartedMessage, isCronRunNotStartedNotice } from "../lib/cron/run-feedback.ts";
import {
  watchCronJobDefinition,
  type CronJobObservation,
} from "../lib/cron/watch-job-definition.ts";
import { formatUiError } from "../lib/format-error.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { showToast } from "../lib/toast.ts";
import { SidebarDropdown, renderSidebarMenuAction } from "./app-sidebar-dropdown.tsx";
import { confirmCronJobRemoval } from "./confirm-cron-job-removal.ts";
import { resolveSidebarAttentionKey } from "./sidebar-attention-dismissals.ts";
import type { MenuItem } from "./solid/menu.tsx";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

export type AutomationMenuPoint = { id: string; anchor: HTMLElement; x: number; y: number };

/** Compact inventory rows omit ownership, configuration revisions and script-copy restrictions.
 * Only the open menu observes a full definition. */
export function AutomationRowMenu(props: {
  point: AutomationMenuPoint;
  job: CronCompactJob;
  currentJob: () => CronCompactJob | undefined;
  unread: boolean;
  onClose: () => void;
  onRemoved: () => void;
  navigate: (search: string) => void;
}) {
  const app = useApplication();
  const [state, publish] = createSignal<CronJobObservation>({ loading: true, writable: false });
  let watch: ReturnType<typeof watchCronJobDefinition> | undefined;
  onSettled(() => {
    const observer = watchCronJobDefinition(app.gateway, props.point.id, publish);
    watch = observer;
    return () => observer.dispose();
  });
  const name = () => props.job.displayName ?? props.job.name;
  const items = createMemo<MenuItem[]>(() => {
    const observed = state();
    const job = observed.job;
    const locked = !observed.writable;
    const enabled = job?.enabled ?? props.job.enabled;
    const item = renderSidebarMenuAction;
    return [
      ...(enabled || job?.payloadSource?.kind !== "scriptCopy"
        ? [
            item("run", t("cron.actions.runNow"), "zap", {
              disabled: locked || Boolean(observed.running),
            }),
          ]
        : []),
      item(
        "toggle",
        t(enabled ? "cron.actions.disable" : "cron.actions.enable"),
        enabled ? "pause" : "play",
        { disabled: locked },
      ),
      item("edit", t("cron.detail.edit"), "pencil", { disabled: locked }),
      item("clone", t("cron.actions.clone"), "copy", {
        disabled: locked || !readGatewayOperatorAccess(app.gateway.snapshot).canAdmin,
      }),
      ...(props.unread
        ? [
            item("read", t("cron.actions.markRead"), "checkCheck", {
              disabled: !resolveSidebarAttentionKey(app.gateway),
            }),
          ]
        : []),
      {
        ...item("remove", t("cron.actions.remove"), "trash", { disabled: locked }),
        variant: "danger",
      },
    ];
  });
  async function select(id: string) {
    const row = props.job;
    if (id === "read" && row.lastMeaningfulResult) {
      app.sidebarAttention.markAutomationResultRead(row.id, row.lastMeaningfulResult.atMs);
      return;
    }
    const observed = state();
    const job = observed.job;
    const client = app.gateway.snapshot.client;
    if (!client || !job || !observed.writable) {
      return;
    }
    const search = "?job=" + encodeURIComponent(job.id);
    const scope = gatewayPresentationScope(app.gateway);
    const isCurrent = () =>
      scope === gatewayPresentationScope(app.gateway) && client === app.gateway.snapshot.client;
    try {
      switch (id) {
        case "edit":
          props.navigate(search + "&tab=settings");
          break;
        case "clone":
          props.navigate(search + "&clone");
          break;
        case "toggle":
          await patchCronJobDefinition(client, job, { enabled: !job.enabled });
          break;
        case "run": {
          const result = await watch?.run();
          if (!result || !isCurrent()) {
            break;
          }
          if (!result.ok || ("ran" in result && !result.ran)) {
            showToast({
              severity: isCronRunNotStartedNotice(result) ? "info" : "error",
              message: cronRunNotStartedMessage(result),
            });
          } else {
            showToast({
              severity: "success",
              message:
                "enqueued" in result && result.enqueued
                  ? t("cron.runQueued", { runId: result.runId })
                  : t("chat.sessionAutomation.runStarted", { name: job.displayName ?? job.name }),
            });
          }
          break;
        }
        case "remove": {
          if (
            !(await confirmCronJobRemoval(job)) ||
            !isCurrent() ||
            props.currentJob()?.updatedAtMs !== job.updatedAtMs
          ) {
            break;
          }
          await client.request("cron.remove", { id: job.id });
          if (isCurrent()) {
            props.onRemoved();
          }
          break;
        }
      }
    } catch (error) {
      if (isCurrent()) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    }
  }
  return (
    <SidebarDropdown
      position={props.point}
      anchor={props.point.anchor}
      label={t("cron.actions.moreJob", { name: name() })}
      class="sidebar-customize-menu"
      items={items()}
      onSelect={(id) => void select(id)}
      onClose={props.onClose}
    />
  );
}
