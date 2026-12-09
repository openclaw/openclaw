import type { JSX } from "@solidjs/web";
import {
  action,
  type Accessor,
  createMemo,
  createOptimistic,
  Errored,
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
import { Icon } from "../../../components/solid/icon.tsx";
import { isCronInventoryInvalidation } from "../../../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../../../lib/cron/inventory.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { showToast } from "../../../lib/toast.ts";

export type ScheduledRetryLine = {
  waiting: boolean;
  resetAt: number;
  time: string;
  control: JSX.Element;
};

export function ChatScheduledRetry(props: {
  sessionKey: string;
  agentId: string;
  runId: string;
  sessionModelRevision?: string;
  resetAt: number;
  children: (schedule: Accessor<ScheduledRetryLine | undefined>) => JSX.Element;
}) {
  const app = useApplication();
  const gateway = projectGateway(app.gateway);
  const target = createMemo(() => ({
    sessionKey: props.sessionKey,
    agentId: props.agentId,
    runId: props.runId,
    sessionModelRevision: props.sessionModelRevision,
  }));
  const declarationKey = () => `chat-retry:${target().runId}`;
  const canManage = () =>
    ["cron.add", "cron.remove"].every((method) =>
      canCallGatewayMethod(gateway.read().snapshot, method, "operator.admin", {
        requireAdvertisement: false,
      }),
    );
  const inventory = createMemo(async () => {
    const client = gateway.read().snapshot.client;
    const { sessionKey, agentId } = target();
    const key = declarationKey();
    if (!client || !canManage()) {
      return undefined;
    }
    const [{ session }, page, status] = await Promise.all([
      app.sessions.describe({ key: sessionKey, agentId }),
      readCompactCronInventory(client, { sessionKey, sessionAgentId: agentId }, { refresh: true }),
      client.request<CronStatus>("cron.status", {}),
    ]);
    if (
      !session?.lastSubmittedModel ||
      (session.modelOverrideSource !== "auto" &&
        (session.lastSubmittedModel.provider !== session.modelProvider ||
          session.lastSubmittedModel.model !== session.model))
    ) {
      return undefined;
    }
    const match = page.jobs.find((entry) => entry.declarationKey === key);
    const job = match ? await client.request<CronJob>("cron.get", { id: match.id }) : undefined;
    return { job, enabled: status.enabled };
  });
  const job = () => {
    const current = inventory()?.job;
    return current?.enabled && !current.state.oneShotEnded ? current : undefined;
  };
  const [saving, setSaving] = createOptimistic(false);
  const change = action(function* () {
    const client = gateway.read().snapshot.client;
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
    } finally {
      yield refresh(inventory);
    }
  });
  function onCronEvent(event: GatewayEventFrame) {
    if (event.event === "cron" || isCronInventoryInvalidation(event)) {
      void refresh(inventory);
    }
  }
  onSettled(() => {
    const update = () => void refresh(inventory);
    const stops = [
      app.gateway.subscribeEvents(onCronEvent),
      listen(document, "visibilitychange", update),
      listen(globalThis, "focus", update),
    ];
    return () => stops.forEach((stop) => stop());
  });
  const time = () =>
    new Date(props.resetAt).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
  const control = () => (
    <button
      type="button"
      class="btn btn--sm btn--ghost chat-run-failure__retry"
      title={new Date(props.resetAt).toLocaleString()}
      disabled={saving()}
      onClick={() =>
        void change().catch((error: unknown) =>
          showToast({ message: formatUiError(error), severity: "error" }),
        )
      }
    >
      <Show when={!job()}>
        <Icon name="clock" />
      </Show>
      {job() ? t("common.cancel") : t("chat.recovery.tryAt", { time: time() })}
    </button>
  );
  const schedule = createMemo(() =>
    canManage() && (job() || (inventory()?.enabled && props.resetAt > readVisibleTime(1_000)))
      ? {
          waiting: Boolean(job()),
          resetAt: props.resetAt,
          time: time(),
          control: control(),
        }
      : undefined,
  );
  return (
    <Errored
      fallback={() => {
        const unavailable = createMemo(() => ({
          waiting: false,
          resetAt: props.resetAt,
          time: time(),
          control: (
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              onClick={() => void refresh(inventory)}
            >
              {t("chat.recovery.retryScheduleUnavailable")}
            </button>
          ),
        }));
        return <>{props.children(unavailable)}</>;
      }}
    >
      <Show when={{ value: schedule() }}>{(ready) => props.children(() => ready().value)}</Show>
    </Errored>
  );
}
