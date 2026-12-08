import type { JSX } from "@solidjs/web";
import {
  action,
  type Accessor,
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
import { Icon } from "../../../components/solid/icon.tsx";
import { isCronInventoryInvalidation } from "../../../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../../../lib/cron/inventory.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { useGatewayPage } from "../../../lib/reactive/gateway-page.ts";
import { t } from "../../../lib/reactive/i18n.ts";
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
  resetAt: number;
  children: (schedule: Accessor<ScheduledRetryLine | undefined>) => JSX.Element;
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
  const job = () => {
    const current = inventory()?.job;
    return current?.enabled && !current.state.oneShotEnded ? current : undefined;
  };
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
    new Date(props.resetAt).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
  const available = createMemo(() =>
    Boolean(
      canManage() && (job() || (inventory()?.enabled && props.resetAt > readVisibleTime(1_000))),
    ),
  );
  const control = (pending = false) => (
    <button
      type="button"
      class="btn btn--sm btn--ghost chat-run-failure__retry"
      title={new Date(props.resetAt).toLocaleString()}
      disabled={pending || saving()}
      aria-busy={pending ? "true" : undefined}
      onClick={() =>
        void change().catch((error: unknown) =>
          showToast({ message: formatUiError(error), severity: "error" }),
        )
      }
    >
      <Show when={pending || !job()}>
        <Icon name="clock" />
      </Show>
      {!pending && job() ? t("common.cancel") : t("chat.recovery.tryAt", { time: time() })}
    </button>
  );
  const schedule = createMemo(() =>
    available()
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
      fallback={() =>
        props.children(() => ({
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
        }))
      }
    >
      <Loading
        fallback={props.children(() =>
          canManage() && props.resetAt > readVisibleTime(1_000)
            ? {
                waiting: false,
                resetAt: props.resetAt,
                time: time(),
                control: control(true),
              }
            : undefined,
        )}
      >
        {props.children(schedule)}
      </Loading>
    </Errored>
  );
}
