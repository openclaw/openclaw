import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Check } from "typebox/value";
import { PluginInstallSetupReviewSchema } from "../../../../packages/gateway-protocol/src/schema/plugin-install-setup.ts";
import {
  PluginsInstallProgressEventSchema,
  PluginsReloadResultSchema,
  type PluginInstallActivity,
} from "../../../../packages/gateway-protocol/src/schema/plugins.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import type { PluginInstallRequest, PluginMutationResult } from "../../lib/plugins/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { readPluginInstallPolicyWarning } from "./install-policy-warning.ts";

export type PluginInstallRetry =
  | { kind: "install"; request: PluginInstallRequest }
  | { kind: "reload"; pluginId: string };

export type PluginInstallProgress = {
  startedAt: number;
  activities: readonly PluginInstallActivity[];
  finishedAt?: number;
  retry?: PluginInstallRetry;
  savedPluginId?: string;
  operation?: "reload";
  failure?: { title: string; recovery: string; detail: string };
};

function freshInstallIntent(original: PluginInstallRequest): PluginInstallRetry {
  // A new install obtains new policy/capability acknowledgements; don't retain old
  // review tokens or the originating chat in an application-scoped retry receipt.
  const {
    sessionKey: _sessionKey,
    agentId: _agentId,
    acknowledgeInstallPolicyWarning: _policy,
    acknowledgeCapabilities: _capabilities,
    acknowledgeSetup: _setup,
    ...request
  } = original;
  return { kind: "install", request };
}

function isRetryableLeaseRefusal(error: unknown) {
  if (
    !isGatewayProtocolResponseError(error) ||
    error.gatewayCode !== "UNAVAILABLE" ||
    !error.retryable
  ) {
    return false;
  }
  const details = asOptionalRecord(error.details);
  // Pre-admission contention carries only this marker, never a persistence or runtime outcome.
  return details?.mutationAccepted === false && Object.keys(details).length === 1;
}

function canRetryActivation(error: unknown) {
  if (!isGatewayProtocolResponseError(error)) {
    return false;
  }
  const details = asOptionalRecord(error.details);
  const runtime = asOptionalRecord(details?.runtime);
  // Only the runtime owner can distinguish a drain timeout from other failures
  // during the same phase. Never infer the action from the phase or error text.
  return (
    error.gatewayCode === "UNAVAILABLE" &&
    details?.retryActivation === true &&
    details.mutationAccepted !== false &&
    details.runtimeAttempt === undefined &&
    runtime?.committed === false &&
    runtime.runtimeRestorationFailed !== true &&
    runtime.phase === "drain"
  );
}

export function describePluginInstallFailure(error: unknown, request: PluginInstallRequest) {
  const details =
    error instanceof GatewayRequestError ? asOptionalRecord(error.details) : undefined;
  const persistence = asOptionalRecord(details?.persistence);
  const policyWarning = readPluginInstallPolicyWarning(error);
  const setupReview = Check(PluginInstallSetupReviewSchema, details?.installSetup)
    ? details.installSetup
    : undefined;
  const savedInstall =
    persistence?.operation === "install" &&
    typeof persistence.pluginId === "string" &&
    persistence.pluginId.trim() &&
    persistence.pluginId === persistence.pluginId.trim()
      ? persistence.pluginId
      : undefined;
  const rejected = details?.pluginInstallRejected === true;
  // A correlated response is not itself a persistence fact. Only a refusal by the
  // install owner (or a retryable lease refusal before admission) permits replay.
  const retryableInstall =
    isRetryableLeaseRefusal(error) ||
    (rejected &&
      isGatewayProtocolResponseError(error) &&
      error.gatewayCode === "UNAVAILABLE" &&
      !policyWarning &&
      details.persistence === undefined &&
      details.runtime === undefined &&
      details.runtimeAttempt === undefined &&
      details.capabilityConsentCode === undefined &&
      details.installPolicyCode === undefined &&
      (details.pluginInstallCode === undefined ||
        details.pluginInstallCode === "artifact_unavailable" ||
        details.pluginInstallCode === "artifact_download_unavailable" ||
        details.pluginInstallCode === "clawhub_security_unavailable"));
  const retry: PluginInstallRetry | undefined =
    savedInstall && !policyWarning && canRetryActivation(error)
      ? { kind: "reload", pluginId: savedInstall }
      : retryableInstall
        ? freshInstallIntent(request)
        : undefined;
  const failureState = savedInstall ? "saved" : rejected ? "rejected" : retry ? "retry" : "unknown";
  const failure = {
    title: t(`pluginsPage.installProgress.${failureState}.title`),
    recovery: rejected && !retry ? "" : t(`pluginsPage.installProgress.${failureState}.recovery`),
    detail: formatUiError(error),
  };
  return { details, policyWarning, setupReview, retry, savedInstall, failure };
}

const owners = new WeakMap<ApplicationGateway, PluginInstallOperations>();

/** One application-scoped receipt owner: navigation never retires an admitted installation. */
export function pluginInstallOperations(gateway: ApplicationGateway) {
  let owner = owners.get(gateway);
  if (!owner) {
    owner = new PluginInstallOperations(gateway);
    owners.set(gateway, owner);
  }
  return owner;
}

class PluginInstallOperations {
  private readonly entries = new Map<string, PluginInstallProgress>();

  get progress(): ReadonlyMap<string, PluginInstallProgress> {
    return this.entries;
  }
  private readonly listeners = new Set<(event: { identity?: string; settled: boolean }) => void>();
  constructor(private readonly gateway: ApplicationGateway) {
    const connection = createGatewayConnectionLifecycle(gateway.snapshot);
    let client = gateway.snapshot.client;
    gateway.subscribe((snapshot) => {
      const clientChanged = snapshot.client !== client;
      const connectionChanged = connection.transition(snapshot);
      client = snapshot.client;
      if (!connectionChanged) {
        return;
      }
      if (clientChanged) {
        this.entries.clear();
      } else {
        for (const [identity, progress] of this.entries) {
          if (progress.finishedAt !== undefined && !progress.failure) {
            this.entries.delete(identity);
          }
        }
      }
      // Gateway subscribers already own the reconnect refresh.
      this.publish();
    });
  }

  reconcilePluginInventory(fact: "installed" | "removed", catalogId: string, pluginId?: string) {
    // Installed inventory confirms persistence only; removal retires saved activation work too.
    for (const [identity, progress] of this.entries) {
      if (
        progress.finishedAt !== undefined &&
        (fact === "removed" || !progress.savedPluginId) &&
        (identity === "install:" + catalogId ||
          (pluginId && (identity === "plugin:" + pluginId || progress.savedPluginId === pluginId)))
      ) {
        this.entries.delete(identity);
        // The reader already has authoritative state; do not trigger another read.
        this.publish(identity);
      }
    }
  }

  clearFinished(identity: string) {
    if (this.entries.get(identity)?.finishedAt !== undefined) {
      this.entries.delete(identity);
      this.publish(identity, true);
    }
  }

  subscribe(notify: (event: { identity?: string; settled: boolean }) => void) {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  }

  private publish(identity?: string, settled = false) {
    for (const notify of this.listeners) {
      notify({ identity, settled });
    }
  }

  async reload(client: GatewayBrowserClient, identity: string, receipt: PluginInstallProgress) {
    const retry = receipt.retry;
    if (
      retry?.kind !== "reload" ||
      this.entries.get(identity) !== receipt ||
      this.gateway.snapshot.client !== client
    ) {
      throw new Error(t("pluginsPage.installAvailabilityChanged"));
    }
    const { pluginId } = retry;
    // Reload has no installer progress stream. Retain completed file work and show
    // only the runtime action we are actually performing as in progress.
    const runtime = { activityId: "reload", stage: "runtime", status: "started" } as const;
    const previousSteps = receipt.activities.filter(
      (step) => step.stage !== "runtime" && step.status === "completed",
    );
    const progress: PluginInstallProgress = {
      startedAt: Date.now(),
      savedPluginId: pluginId,
      operation: "reload",
      activities: [...previousSteps, runtime],
    };
    this.entries.set(identity, progress);
    this.publish(identity);
    const current = () =>
      this.gateway.snapshot.client === client && this.entries.get(identity) === progress;
    try {
      const result = await client.request("plugins.reload", { plugins: [{ pluginId }] });
      if (
        !Check(PluginsReloadResultSchema, result) ||
        result.pluginIds.length !== 1 ||
        result.pluginIds[0] !== pluginId
      ) {
        throw new Error(t("pluginsPage.installProgress.runtime.failed"));
      }
      if (current()) {
        this.entries.delete(identity);
        this.publish(identity, true);
      }
      return result;
    } catch (error) {
      if (current()) {
        this.entries.set(identity, {
          ...progress,
          finishedAt: Date.now(),
          activities: [...previousSteps, { ...runtime, status: "failed" }],
          retry: isRetryableLeaseRefusal(error) || canRetryActivation(error) ? retry : undefined,
          failure: {
            title: t("pluginsPage.installProgress.saved.title"),
            recovery: t("pluginsPage.installProgress.saved.recovery"),
            detail: formatUiError(error),
          },
        });
        this.publish(identity, true);
      }
      throw error;
    }
  }

  async run(client: GatewayBrowserClient, request: PluginInstallRequest, identity: string) {
    const previous = this.entries.get(identity);
    if (
      this.gateway.snapshot.client !== client ||
      (previous &&
        (previous.finishedAt === undefined ||
          (previous.failure
            ? previous.retry?.kind !== "install"
            : !request.acknowledgeInstallPolicyWarning && !request.acknowledgeSetup)))
    ) {
      // Other surfaces (including chat cards) share this owner and may queue before
      // a newer attempt settles. Never replace a pending or uncertain saved receipt.
      throw new Error(t("pluginsPage.installAvailabilityChanged"));
    }
    let progress: PluginInstallProgress = { startedAt: Date.now(), activities: [] };
    this.entries.set(identity, progress);
    this.publish(identity);
    const current = () =>
      this.gateway.snapshot.client === client && this.entries.get(identity) === progress;
    let requestId: string | undefined;
    const unsubscribe = this.gateway.subscribeEvents((event) => {
      if (
        event.event !== "plugins.install.progress" ||
        !Check(PluginsInstallProgressEventSchema, event.payload) ||
        event.payload.requestId !== requestId ||
        !current()
      ) {
        return;
      }
      const activity = event.payload;
      const index = progress.activities.findIndex((row) => row.activityId === activity.activityId);
      progress = {
        ...progress,
        activities:
          index < 0
            ? [...progress.activities, activity]
            : progress.activities.map((row, at) => (at === index ? activity : row)),
      };
      this.entries.set(identity, progress);
      this.publish(identity);
    });
    try {
      const result = await client.request<PluginMutationResult>("plugins.install", request, {
        onSent: (id) => {
          requestId = id;
        },
      });
      if (current()) {
        this.entries.delete(identity);
        this.publish(identity, true);
      }
      return result;
    } catch (error) {
      if (current()) {
        const { retry, failure, policyWarning, setupReview, savedInstall } =
          describePluginInstallFailure(error, request);
        progress = {
          ...progress,
          finishedAt: Date.now(),
          retry,
          savedPluginId: savedInstall,
          ...((!policyWarning && !setupReview) || savedInstall ? { failure } : {}),
        };
        this.entries.set(identity, progress);
        this.publish(identity, true);
      }
      throw error;
    } finally {
      unsubscribe();
    }
  }
}
