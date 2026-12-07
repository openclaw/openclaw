import {
  action,
  createMemo,
  createOptimistic,
  Errored,
  Loading,
  onSettled,
  refresh,
  Show,
} from "solid-js";
import type {
  CronAddParams,
  CronAddResult,
  CronJob,
} from "../../../../../packages/gateway-protocol/src/schema/cron.types.js";
import type { GatewayEventFrame } from "../../../api/gateway.ts";
import type { CronStatus } from "../../../api/types.ts";
import { isCronInventoryInvalidation } from "../../../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../../../lib/cron/inventory.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { useGatewayPage } from "../../../lib/reactive/gateway-page.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { showToast } from "../../../lib/toast.ts";

/** Cron owns persistence, cancellation and dispatch; this control only presents its job. */
export function ChatScheduledRetry(props: {
  sessionKey: string;
  agentId: string;
  runId: string;
  resetAt: number;
}) {
  const app = useApplication();
  const gateway = useGatewayPage({
    getGateway: () => app.gateway,
    onPageActivation: () => void refresh(inventory),
  });
  const declarationKey = () => `chat-retry:${props.runId}`;
  const canManage = () =>
    ["cron.add", "cron.remove"].every((method) =>
      canCallGatewayMethod(gateway.snapshot, method, "operator.admin", {
        requireAdvertisement: false,
      }),
    );
  const inventory = createMemo(async () => {
    const client = gateway.client;
    const sessionKey = props.sessionKey;
    const agentId = props.agentId;
    const key = declarationKey();
    if (!client || !canManage()) {
      return undefined;
    }
    const [page, status] = await Promise.all([
      readCompactCronInventory(client, { sessionKey, sessionAgentId: agentId }, { refresh: true }),
      client.request<CronStatus>("cron.status", {}),
    ]);
    const match = page.jobs.find((entry) => entry.declarationKey === key);
    const job = match ? await client.request<CronJob>("cron.get", { id: match.id }) : undefined;
    return { job, enabled: status.enabled };
  });
  const job = () => inventory()?.job;
  const [saving, setSaving] = createOptimistic(false);
  const change = action(function* () {
    const client = gateway.client;
    if (!client || !canManage()) {
      return;
    }
    const current = job();
    const spec = {
      declarationKey: declarationKey(),
      name: t("chat.recovery.scheduledRetryName"),
      agentId: props.agentId,
      sessionKey: props.sessionKey,
      owner: { agentId: props.agentId, sessionKey: props.sessionKey },
      enabled: true,
      deleteAfterRun: true,
      schedule: { kind: "at", at: new Date(props.resetAt).toISOString() },
      sessionTarget: `session:${props.sessionKey}`,
      wakeMode: "now",
      payload: { kind: "agentTurn", message: t("chat.recovery.continuePrompt") },
      delivery: { mode: "none" },
    } satisfies CronAddParams;
    setSaving(true);
    try {
      if (current) {
        if (!current.configRevision) {
          throw new Error(t("chat.recovery.retryScheduleUnavailable"));
        }
        yield client.request("cron.remove", {
          id: current.id,
          expectedConfigRevision: current.configRevision,
        });
      } else {
        const result: CronAddResult = yield client.request<CronAddResult>("cron.add", spec);
        if (result.warning) {
          showToast({ message: result.warning, severity: "warning" });
        }
      }
    } catch (error) {
      showToast({ message: formatUiError(error), severity: "error" });
    } finally {
      // A lost acknowledgement may still have saved the job. Re-read the same cron inventory.
      yield refresh(inventory);
    }
  });
  function onCronEvent(event: GatewayEventFrame) {
    if (event.event === "cron" || isCronInventoryInvalidation(event)) {
      void refresh(inventory);
    }
  }
  onSettled(() => app.gateway.subscribeEvents(onCronEvent));
  const time = () =>
    new Date(props.resetAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  return (
    <Errored
      fallback={() => (
        <button type="button" class="btn btn--sm" onClick={() => void refresh(inventory)}>
          {t("chat.recovery.retryScheduleUnavailable")}
        </button>
      )}
    >
      <Loading>
        <Show when={canManage() && (job() || (inventory()?.enabled && props.resetAt > Date.now()))}>
          <button
            type="button"
            class="btn btn--sm chat-run-failure__retry"
            title={time()}
            disabled={saving()}
            onClick={() =>
              void change().catch((error: unknown) =>
                showToast({ message: formatUiError(error), severity: "error" }),
              )
            }
          >
            {t(job() ? "chat.recovery.cancelScheduledRetry" : "chat.recovery.tryAgainAtReset")}
          </button>
        </Show>
      </Loading>
    </Errored>
  );
}
