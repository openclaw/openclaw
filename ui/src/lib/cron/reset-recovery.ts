import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { operatorScopeSatisfied } from "../../../../src/shared/operator-scope-compat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import type { SidebarAttentionItem } from "../../components/sidebar-attention-entries.ts";
import { t } from "../../i18n/index.ts";
import { isGatewayAvailable } from "../gateway-availability.ts";
import { canExecuteCronJob } from "./human-owner.ts";

type SuspendedAutomation = {
  id: string;
  revision: string;
  name: string;
  wasEnabled: boolean;
  recreate?: true;
  adminRequired?: true;
};

export function canRestoreAutomation(job: SuspendedAutomation) {
  return !job.recreate && !job.adminRequired;
}

type Reauthorization = {
  restored: { id: string; enabled: boolean }[];
  skipped: { id: string; reason: "changed" | "running" | "unavailable" | "approval-required" }[];
};

type Recovery = {
  jobs: SuspendedAutomation[];
  busy: boolean;
  error?: "load" | "restore";
  result?: {
    enabled: number;
    disabled: number;
    skipped: (Reauthorization["skipped"][number] & { name: string })[];
  };
};

const owners = new WeakMap<ApplicationGateway, ReturnType<typeof createRecovery>>();

export function automationRecovery(gateway: ApplicationGateway) {
  let owner = owners.get(gateway);
  if (!owner) {
    owner = createRecovery(gateway);
    owners.set(gateway, owner);
  }
  return owner;
}

function createRecovery(gateway: ApplicationGateway) {
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  let state: Recovery = { jobs: [], busy: false };
  let scope: ReturnType<typeof gatewayPresentationScope> | undefined;
  let client: GatewayBrowserClient | null = null;
  let profileId: string | undefined;
  let checkHost = false;
  let generation = 0;
  let confirmation: AbortController | undefined;

  function publish(next: Recovery) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  function eligibleClient() {
    const snapshot = gateway.snapshot;
    const auth = snapshot.hello?.auth;
    return isGatewayAvailable(snapshot) &&
      auth?.role === "operator" &&
      operatorScopeSatisfied("operator.cron", auth.scopes ?? [])
      ? snapshot.client
      : null;
  }

  function current(request: number) {
    return (
      request === generation &&
      client === eligibleClient() &&
      profileId === gateway.snapshot.selfUser?.id &&
      scope === gatewayPresentationScope(gateway)
    );
  }

  async function refresh(source: "automatic" | "manual" = "manual") {
    if (!client || state.busy) {
      return;
    }
    const request = ++generation;
    const connection = client;
    const reply = source === "automatic" && pendingReconnectReply(connection);
    if (reply && (!(await reply) || connection !== client || !current(request))) {
      return;
    }
    try {
      const { jobs } = await connection.request<{ jobs: SuspendedAutomation[] }>(
        "cron.listSuspended",
        {},
      );
      if (!Array.isArray(jobs)) {
        throw new Error("Invalid cron.listSuspended response");
      }
      const reviewed: SuspendedAutomation[] = [];
      for (const job of jobs) {
        if (!current(request)) {
          return;
        }
        const definition =
          checkHost && !job.recreate
            ? await connection.request<CronJob>("cron.get", { id: job.id }).catch(() => undefined)
            : undefined;
        const adminRequired =
          definition?.id === job.id &&
          definition.configRevision === job.revision &&
          definition.payload &&
          definition.schedule &&
          (definition.schedule.kind !== "stream" || definition.streamExecutionHost === "gateway") &&
          !canExecuteCronJob(gateway, definition);
        reviewed.push(adminRequired ? { ...job, adminRequired: true } : job);
      }
      if (current(request)) {
        publish({
          ...state,
          jobs: reviewed,
          error: state.error === "restore" ? "restore" : undefined,
        });
      }
    } catch {
      if (current(request)) {
        publish({ ...state, error: "load" });
      }
    }
  }

  function synchronize() {
    const next = eligibleClient();
    const identity = gatewayPresentationScope(gateway);
    const profile = gateway.snapshot.selfUser?.id;
    const { canWrite, canAdmin } = readGatewayOperatorAccess(gateway.snapshot);
    const writer = canWrite && !canAdmin;
    if (next === client && scope === identity && profile === profileId && checkHost === writer) {
      return;
    }
    generation++;
    confirmation?.abort();
    client = next;
    checkHost = writer;
    scope = identity;
    profileId = profile;
    publish({ jobs: [], busy: false });
    void refresh("automatic");
  }

  return {
    get state() {
      return state;
    },
    subscribe(listener: () => void) {
      if (listeners.size === 0) {
        const disconnect = gateway.subscribe(synchronize);
        const unsubscribe = gateway.subscribeEvents(({ event, payload }) => {
          if (
            event === "cron.inventory.changed" ||
            (event === "openclawId.people.changed" &&
              asNullableRecord(payload)?.activityOnly !== true)
          ) {
            void refresh("automatic");
          }
        });
        stop = () => {
          disconnect();
          unsubscribe();
          generation++;
          confirmation?.abort();
          scope = undefined;
          client = null;
          state = { jobs: [], busy: false };
        };
        synchronize();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stop?.();
        }
      };
    },
    refresh,
    review() {
      if (client && pendingReconnectReply(client)) {
        void refresh();
      }
    },
    dismissResult() {
      publish({ ...state, result: undefined });
    },
    async restore(confirm: (signal: AbortSignal) => Promise<boolean>) {
      const jobs = state.jobs.filter(canRestoreAutomation);
      if (!client || !jobs.length || state.busy || state.error === "load" || !current(generation)) {
        return;
      }
      const request = ++generation;
      const controller = new AbortController();
      confirmation = controller;
      publish({ jobs: state.jobs, busy: true });
      try {
        if (!(await confirm(controller.signal)) || !current(request)) {
          return;
        }
        const { restored, skipped } = await client.request<Reauthorization>("cron.reauthorize", {
          jobs: jobs.map(({ id, revision }) => ({ id, revision })),
        });
        if (current(request)) {
          const names = new Map(jobs.map(({ id, name }) => [id, name]));
          const enabled = restored.filter((job) => job.enabled).length;
          publish({
            jobs: state.jobs.filter((job) => !canRestoreAutomation(job)),
            busy: true,
            result: {
              enabled,
              disabled: restored.length - enabled,
              skipped: skipped.map(({ id, reason }) => ({ id, reason, name: names.get(id) ?? id })),
            },
          });
        }
      } catch {
        if (current(request)) {
          publish({ ...state, error: "restore" });
        }
      } finally {
        if (current(request)) {
          confirmation = undefined;
          publish({ ...state, busy: false });
          await refresh();
        }
      }
    },
  };
}

/** The sidebar entry announcing automations paused by an OpenClaw ID reset, if any remain. */
export function automationResetAttention(gateway: ApplicationGateway): SidebarAttentionItem | null {
  const paused = automationRecovery(gateway).state.jobs.length;
  return paused
    ? {
        type: "attention",
        category: "system",
        kind: "automationReset",
        dismissal: null,
        requiresAction: true,
        severity: "warning",
        icon: "automations",
        label: t(paused === 1 ? "attention.resetPausedOne" : "attention.resetPaused", {
          count: String(paused),
        }),
        detail: t("attention.resetReview"),
        action: { kind: "navigate", routeId: "cron", search: "?paused" },
        signature: "automationReset",
      }
    : null;
}
