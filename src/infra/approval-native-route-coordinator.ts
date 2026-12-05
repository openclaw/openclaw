import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  filterStringEntries,
  sortUniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import type { ChannelOutboundTargetRef as RouteNoticeTarget } from "../channels/plugins/outbound.types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { formatHumanList } from "../shared/human-list.js";
import type {
  ChannelApprovalNativeDeliveryPlan,
  ChannelApprovalNativePlannedTarget,
} from "./approval-native-delivery.js";
import { buildChannelApprovalNativeTargetKey } from "./approval-native-target-key.js";
import type {
  ApprovalRequestInput as ApprovalRequest,
  ApprovalRequestChannelRouteClass,
  ChannelApprovalKind,
} from "./approval-types.js";

const log = createSubsystemLogger("gateway/approval-route");

type GatewayRequestFn = <T = unknown>(
  method: string,
  params: Record<string, unknown>,
) => Promise<T>;

type ApprovalRouteRuntimeRecord = {
  runtimeId: string;
  handledKinds: ReadonlySet<ChannelApprovalKind>;
  channel?: string;
  channelLabel?: string;
  accountId?: string | null;
  requestGateway: GatewayRequestFn;
  shouldHandle: (request: ApprovalRequest) => boolean | Promise<boolean>;
  classifyRoute: (
    request: ApprovalRequest,
  ) => ApprovalRequestChannelRouteClass | Promise<ApprovalRequestChannelRouteClass>;
};

type ApprovalRouteSkipReason = "ambiguous-owner" | "ineligible" | "owner-unavailable";

type ApprovalRouteReport = {
  runtimeId: string;
  channel?: string;
  channelLabel?: string;
  accountId?: string | null;
  deliveryPlan: ChannelApprovalNativeDeliveryPlan;
  deliveredTargets: readonly ChannelApprovalNativePlannedTarget[];
  uncertainTargets?: readonly ChannelApprovalNativePlannedTarget[];
  requestGateway: GatewayRequestFn;
  skipReason?: ApprovalRouteSkipReason;
};

type PendingApprovalRouteNotice = {
  request: ApprovalRequest;
  approvalKind: ChannelApprovalKind;
  reports: Map<string, ApprovalRouteReport>;
  cleanupTimeout: NodeJS.Timeout;
};

type ApprovalRouteSelectionVerdict =
  | { kind: "selected" }
  | { kind: ApprovalRouteSkipReason }
  | { kind: "selector-error"; error: unknown };

type ApprovalRouteSelection = {
  ready: Promise<void>;
  verdicts: Map<string, ApprovalRouteSelectionVerdict>;
  cleanupTimeout: NodeJS.Timeout;
};

type ApprovalNativeRouteCoordinatorState = {
  activeRuntimes: Map<string, ApprovalRouteRuntimeRecord>;
  pendingNotices: Map<string, PendingApprovalRouteNotice>;
  selections: Map<string, ApprovalRouteSelection>;
  runtimeSeq: number;
  closed: boolean;
};

function createApprovalNativeRouteCoordinatorState(): ApprovalNativeRouteCoordinatorState {
  return {
    activeRuntimes: new Map(),
    pendingNotices: new Map(),
    selections: new Map(),
    runtimeSeq: 0,
    closed: false,
  };
}

function clearApprovalRouteEntry<T extends { cleanupTimeout: NodeJS.Timeout }>(
  entries: Map<string, T>,
  approvalId: string,
): void {
  const entry = entries.get(approvalId);
  if (!entry) {
    return;
  }
  entries.delete(approvalId);
  clearTimeout(entry.cleanupTimeout);
}

async function resolveApprovalRouteSelection(
  state: ApprovalNativeRouteCoordinatorState,
  params: { request: ApprovalRequest; approvalKind: ChannelApprovalKind },
): Promise<ApprovalRouteSelection> {
  const existing = state.selections.get(params.request.id);
  if (existing) {
    await existing.ready;
    return existing;
  }
  const verdicts = new Map<string, ApprovalRouteSelectionVerdict>();
  const timeoutMs = Math.min(Math.max(0, params.request.expiresAtMs - Date.now()), 0x7fffffff);
  const cleanupTimeout = setTimeout(() => {
    clearApprovalRouteEntry(state.selections, params.request.id);
  }, timeoutMs);
  cleanupTimeout.unref?.();
  const selection: ApprovalRouteSelection = {
    verdicts,
    ready: Promise.resolve(),
    cleanupTimeout,
  };
  state.selections.set(params.request.id, selection);
  selection.ready = (async () => {
    const runtimes = Array.from(state.activeRuntimes.values()).filter((runtime) =>
      runtime.handledKinds.has(params.approvalKind),
    );
    const groups = new Map<string, ApprovalRouteRuntimeRecord[]>();
    for (const runtime of runtimes) {
      const key = normalizeLowercaseStringOrEmpty(runtime.channel) || runtime.runtimeId;
      groups.set(key, [...(groups.get(key) ?? []), runtime]);
    }

    for (const group of groups.values()) {
      const eligible: ApprovalRouteRuntimeRecord[] = [];
      for (const runtime of group) {
        try {
          if (
            (await runtime.shouldHandle(params.request)) &&
            !state.closed &&
            state.activeRuntimes.get(runtime.runtimeId) === runtime
          ) {
            eligible.push(runtime);
          }
        } catch (error) {
          verdicts.set(runtime.runtimeId, { kind: "selector-error", error });
        }
      }
      const candidates = eligible.filter(
        (runtime) => !state.closed && state.activeRuntimes.get(runtime.runtimeId) === runtime,
      );
      let routeClass: ApprovalRequestChannelRouteClass;
      try {
        routeClass = (await group[0]?.classifyRoute(params.request)) ?? "unbound";
      } catch (error) {
        for (const runtime of group) {
          verdicts.set(runtime.runtimeId, { kind: "selector-error", error });
        }
        continue;
      }
      if (routeClass === "bound-or-explicit" && candidates.length === 0) {
        for (const runtime of group) {
          if (!verdicts.has(runtime.runtimeId)) {
            verdicts.set(runtime.runtimeId, { kind: "owner-unavailable" });
          }
        }
      } else if (routeClass === "bound-or-explicit" || routeClass === "unbound") {
        const kind =
          routeClass === "bound-or-explicit" || candidates.length === 1
            ? "selected"
            : "ambiguous-owner";
        for (const runtime of candidates) {
          verdicts.set(runtime.runtimeId, { kind });
        }
      }
    }

    for (const runtime of runtimes) {
      if (!verdicts.has(runtime.runtimeId)) {
        verdicts.set(runtime.runtimeId, { kind: "ineligible" });
      }
    }
  })();
  await selection.ready;
  return selection;
}

const defaultCoordinatorState = createApprovalNativeRouteCoordinatorState();
const MAX_APPROVAL_ROUTE_NOTICE_TTL_MS = 5 * 60_000;

function resolvePendingApprovalRouteNotice(
  state: ApprovalNativeRouteCoordinatorState,
  params: {
    request: ApprovalRequest;
    approvalKind: ChannelApprovalKind;
  },
): PendingApprovalRouteNotice {
  const { request, approvalKind } = params;
  const existing = state.pendingNotices.get(request.id);
  if (existing) {
    return existing;
  }
  const timeoutMs = Math.min(
    Math.max(0, request.expiresAtMs - Date.now()),
    MAX_APPROVAL_ROUTE_NOTICE_TTL_MS,
  );
  const cleanupTimeout = setTimeout(() => {
    void maybeFinalizeApprovalRouteNotice(state, request.id, { force: true });
  }, timeoutMs);
  cleanupTimeout.unref?.();
  const entry: PendingApprovalRouteNotice = {
    request,
    approvalKind,
    reports: new Map(),
    cleanupTimeout,
  };
  state.pendingNotices.set(request.id, entry);
  return entry;
}

function resolveRouteNoticeTargetFromRequest(request: ApprovalRequest): RouteNoticeTarget | null {
  const channel = request.request.turnSourceChannel?.trim();
  const to = request.request.turnSourceTo?.trim();
  if (!channel || !to) {
    return null;
  }
  return {
    channel,
    to,
    accountId: request.request.turnSourceAccountId ?? undefined,
    threadId: request.request.turnSourceThreadId ?? undefined,
  };
}

function resolveFallbackRouteNoticeTarget(report: ApprovalRouteReport): RouteNoticeTarget | null {
  const channel = report.channel?.trim();
  const to = report.deliveryPlan.originTarget?.to?.trim();
  if (!channel || !to) {
    return null;
  }
  return {
    channel,
    to,
    accountId: report.accountId ?? undefined,
    threadId: report.deliveryPlan.originTarget?.threadId ?? undefined,
  };
}

function didReportPossiblyDeliverToOrigin(
  report: ApprovalRouteReport,
  originAccountId?: string,
): boolean {
  const originTarget = report.deliveryPlan.originTarget;
  if (!originTarget) {
    return false;
  }
  const reportAccountId = normalizeOptionalString(report.accountId);
  if (
    originAccountId !== undefined &&
    reportAccountId !== undefined &&
    reportAccountId !== originAccountId
  ) {
    return false;
  }
  const originKey = buildChannelApprovalNativeTargetKey(originTarget);
  return [...report.deliveredTargets, ...(report.uncertainTargets ?? [])].some(
    (plannedTarget) => buildChannelApprovalNativeTargetKey(plannedTarget.target) === originKey,
  );
}

function readAllowedDecisionStrings(request: ApprovalRequest): string[] | undefined {
  const allowedDecisions =
    "allowedDecisions" in request.request ? request.request.allowedDecisions : undefined;
  if (!Array.isArray(allowedDecisions)) {
    return undefined;
  }
  return filterStringEntries(allowedDecisions);
}

function resolveApprovalRouteNotice(params: {
  state: ApprovalNativeRouteCoordinatorState;
  approvalKind: ChannelApprovalKind;
  request: ApprovalRequest;
  reports: readonly ApprovalRouteReport[];
  missingSelectedRuntime: boolean;
}): { requestGateway: GatewayRequestFn; target: RouteNoticeTarget; text: string } | null {
  const explicitTarget = resolveRouteNoticeTargetFromRequest(params.request);
  const originChannel = normalizeLowercaseStringOrEmpty(
    explicitTarget?.channel ?? params.request.request.turnSourceChannel,
  );
  const fallbackTarget =
    params.reports
      .filter(
        (report) =>
          normalizeLowercaseStringOrEmpty(report.channel) === originChannel || !originChannel,
      )
      .map(resolveFallbackRouteNoticeTarget)
      .find((target) => target !== null) ?? null;
  const target = explicitTarget
    ? {
        ...fallbackTarget,
        ...explicitTarget,
        accountId: explicitTarget.accountId ?? fallbackTarget?.accountId,
        threadId: explicitTarget.threadId ?? fallbackTarget?.threadId,
      }
    : fallbackTarget;
  if (!target) {
    return null;
  }
  const buildNotice = (buildText: () => string, allowActiveRuntimeFallback = false) => {
    const requestGateway =
      params.reports.find((report) => params.state.activeRuntimes.has(report.runtimeId))
        ?.requestGateway ??
      params.reports[0]?.requestGateway ??
      (allowActiveRuntimeFallback
        ? Array.from(params.state.activeRuntimes.values())[0]?.requestGateway
        : undefined);
    return requestGateway ? { requestGateway, target, text: buildText() } : null;
  };
  const originAccountId = normalizeOptionalString(target.accountId);
  const deliveredAnyTarget = params.reports.some((report) => report.deliveredTargets.length > 0);
  // Missing confirmation is not proof of non-delivery. Do not replay the prompt
  // as a manual fallback, or claim an uncertain origin send went elsewhere.
  if (!deliveredAnyTarget && params.reports.some((report) => report.uncertainTargets?.length)) {
    return null;
  }
  const ambiguousOwner = params.reports.some((report) => report.skipReason === "ambiguous-owner");
  const requiresManualFallback =
    ambiguousOwner || params.reports.some((report) => report.skipReason === "owner-unavailable");
  if (
    !deliveredAnyTarget &&
    (params.reports.some((report) => report.deliveryPlan.targets.length > 0) ||
      requiresManualFallback ||
      params.missingSelectedRuntime)
  ) {
    return buildNotice(() => {
      if (ambiguousOwner) {
        const surface =
          params.approvalKind === "plugin" ? "Control UI or terminal UI" : "Control UI";
        return `Approval required, but multiple channel accounts can handle this request. Open the ${surface} to approve it.`;
      }
      // Only exec ids are long command ids; plugin ids can be short semantic ids.
      const commandId =
        params.approvalKind === "exec" && params.request.id.length > 8
          ? params.request.id.slice(0, 8)
          : params.request.id;
      const allowedDecisions = readAllowedDecisionStrings(params.request);
      const decisions = (
        allowedDecisions?.length ? allowedDecisions : ["allow-once", "allow-always", "deny"]
      ).join("|");
      return [
        "Approval required. I could not deliver the native approval request.",
        `Reply with: /approve ${commandId} ${decisions}`,
        "If the short code is ambiguous, use the full id in /approve.",
      ].join("\n");
    }, true);
  }

  // If any same-channel runtime already delivered into the origin chat, every
  // other fallback delivery becomes supplemental and should not trigger a notice.
  const originDelivered = params.reports.some((report) => {
    if (originChannel && normalizeLowercaseStringOrEmpty(report.channel) !== originChannel) {
      return false;
    }
    return didReportPossiblyDeliverToOrigin(report, originAccountId);
  });
  if (originDelivered) {
    return null;
  }

  const destinations = params.reports.flatMap((report) => {
    if (!report.channelLabel || report.deliveredTargets.length === 0) {
      return [];
    }
    const reportChannel = normalizeLowercaseStringOrEmpty(report.channel);
    if (
      originChannel &&
      reportChannel === originChannel &&
      !report.deliveryPlan.notifyOriginWhenDmOnly
    ) {
      return [];
    }
    const reportAccountId = normalizeOptionalString(report.accountId);
    if (
      originChannel &&
      reportChannel === originChannel &&
      originAccountId !== undefined &&
      reportAccountId !== undefined &&
      reportAccountId !== originAccountId
    ) {
      return [];
    }
    const surfaces = new Set(report.deliveredTargets.map((delivered) => delivered.surface));
    return [
      surfaces.size === 1 && surfaces.has("approver-dm")
        ? `${report.channelLabel} DMs`
        : report.channelLabel,
    ];
  });
  const uniqueDestinations = sortUniqueStrings(destinations.map((value) => value.trim())).filter(
    Boolean,
  );
  if (uniqueDestinations.length === 0) {
    return null;
  }

  return buildNotice(
    () =>
      `Approval required. I sent the approval request to ${formatHumanList(uniqueDestinations)}, not this chat.`,
  );
}

/** Returns whether a native approval runtime is active for the requested channel/account scope. */
export function hasActiveApprovalNativeRouteRuntime(params: {
  approvalKind: ChannelApprovalKind;
  channel?: string | null;
  accountId?: string | null;
}): boolean {
  return hasActiveApprovalNativeRouteRuntimeForState(defaultCoordinatorState, params);
}

function hasActiveApprovalNativeRouteRuntimeForState(
  state: ApprovalNativeRouteCoordinatorState,
  params: {
    approvalKind: ChannelApprovalKind;
    channel?: string | null;
    accountId?: string | null;
  },
): boolean {
  const channel = normalizeLowercaseStringOrEmpty(params.channel);
  const accountId = normalizeOptionalString(params.accountId);
  const matchingRuntimes = Array.from(state.activeRuntimes.values()).filter((runtime) => {
    if (!runtime.handledKinds.has(params.approvalKind)) {
      return false;
    }
    if (channel && normalizeLowercaseStringOrEmpty(runtime.channel) !== channel) {
      return false;
    }
    const runtimeAccountId = normalizeOptionalString(runtime.accountId);
    return (
      accountId === undefined || runtimeAccountId === undefined || runtimeAccountId === accountId
    );
  });
  return accountId === undefined ? matchingRuntimes.length === 1 : matchingRuntimes.length > 0;
}

async function maybeFinalizeApprovalRouteNotice(
  state: ApprovalNativeRouteCoordinatorState,
  approvalId: string,
  options?: { force?: boolean },
): Promise<void> {
  const entry = state.pendingNotices.get(approvalId);
  if (!entry) {
    return;
  }
  const selection = state.selections.get(approvalId);
  if (!selection) {
    return;
  }
  if (!options?.force) {
    for (const runtimeId of selection.verdicts.keys()) {
      if (!entry.reports.has(runtimeId)) {
        return;
      }
    }
  }
  const missingSelectedRuntime = Array.from(selection.verdicts).some(
    ([runtimeId, verdict]) => verdict.kind === "selected" && !entry.reports.has(runtimeId),
  );

  const reports = Array.from(entry.reports.values());
  const notice = resolveApprovalRouteNotice({
    state,
    approvalKind: entry.approvalKind,
    request: entry.request,
    reports,
    missingSelectedRuntime,
  });
  clearApprovalRouteEntry(state.pendingNotices, approvalId);
  if (!notice) {
    return;
  }

  try {
    await notice.requestGateway("send", {
      channel: notice.target.channel,
      to: notice.target.to,
      accountId: notice.target.accountId ?? undefined,
      threadId: notice.target.threadId ?? undefined,
      message: notice.text,
      idempotencyKey: `approval-route-notice:${approvalId}`,
    });
  } catch (error) {
    // Best effort, but recorded: when native delivery reached no one, this notice
    // carried the only /approve instructions.
    log.warn(
      `Approval route notice not delivered (approval ${approvalId}, channel ${notice.target.channel}): ${formatErrorMessage(error)}`,
    );
  }
}

/** Tracks native approval deliveries and sends origin-chat notices after all observed runtimes report. */
export function createApprovalNativeRouteReporter(
  params: Omit<ApprovalRouteRuntimeRecord, "runtimeId">,
) {
  return createApprovalNativeRouteReporterForState(defaultCoordinatorState, params);
}

function createApprovalNativeRouteReporterForState(
  state: ApprovalNativeRouteCoordinatorState,
  params: Omit<ApprovalRouteRuntimeRecord, "runtimeId">,
) {
  const runtimeId = `native-approval-route:${++state.runtimeSeq}`;
  let registered = false;

  const report = async (payload: {
    approvalKind: ChannelApprovalKind;
    request: ApprovalRequest;
    deliveryPlan: ChannelApprovalNativeDeliveryPlan;
    deliveredTargets: readonly ChannelApprovalNativePlannedTarget[];
    uncertainTargets?: readonly ChannelApprovalNativePlannedTarget[];
    skipReason?: ApprovalRouteSkipReason;
  }): Promise<void> => {
    if (state.closed || !registered || !params.handledKinds.has(payload.approvalKind)) {
      return;
    }
    const selection = await resolveApprovalRouteSelection(state, payload);
    if (
      state.closed ||
      !registered ||
      state.selections.get(payload.request.id) !== selection ||
      !selection.verdicts.has(runtimeId)
    ) {
      return;
    }
    const entry = resolvePendingApprovalRouteNotice(state, payload);
    entry.reports.set(runtimeId, {
      runtimeId,
      channel: params.channel,
      channelLabel: params.channelLabel,
      accountId: params.accountId,
      deliveryPlan: payload.deliveryPlan,
      deliveredTargets: payload.deliveredTargets,
      uncertainTargets: payload.uncertainTargets,
      requestGateway: params.requestGateway,
      skipReason: payload.skipReason,
    });
    await maybeFinalizeApprovalRouteNotice(state, payload.request.id);
  };

  return {
    async selectRequest(payload: {
      approvalKind: ChannelApprovalKind;
      request: ApprovalRequest;
    }): Promise<ApprovalRouteSelectionVerdict> {
      if (state.closed || !params.handledKinds.has(payload.approvalKind)) {
        return { kind: "ineligible" };
      }
      if (!registered) {
        try {
          return (await params.shouldHandle(payload.request)) && !state.closed
            ? { kind: "selected" }
            : { kind: "ineligible" };
        } catch (error) {
          return { kind: "selector-error", error };
        }
      }
      const selection = await resolveApprovalRouteSelection(state, payload);
      if (state.closed || !registered || state.selections.get(payload.request.id) !== selection) {
        return { kind: "ineligible" };
      }
      resolvePendingApprovalRouteNotice(state, payload);
      return selection.verdicts.get(runtimeId) ?? { kind: "ineligible" };
    },
    start(): void {
      if (state.closed || registered) {
        return;
      }
      state.activeRuntimes.set(runtimeId, {
        runtimeId,
        handledKinds: params.handledKinds,
        channel: params.channel,
        channelLabel: params.channelLabel,
        accountId: params.accountId,
        requestGateway: params.requestGateway,
        shouldHandle: params.shouldHandle,
        classifyRoute: params.classifyRoute,
      });
      registered = true;
    },
    async reportSkipped(paramsValue: {
      approvalKind: ChannelApprovalKind;
      request: ApprovalRequest;
      reason: ApprovalRouteSkipReason;
    }): Promise<void> {
      await report({
        approvalKind: paramsValue.approvalKind,
        request: paramsValue.request,
        deliveryPlan: {
          targets: [],
          originTarget: null,
          notifyOriginWhenDmOnly: false,
        },
        deliveredTargets: [],
        skipReason: paramsValue.reason,
      });
    },
    async reportDelivery(paramsLocal: {
      approvalKind: ChannelApprovalKind;
      request: ApprovalRequest;
      deliveryPlan: ChannelApprovalNativeDeliveryPlan;
      deliveredTargets: readonly ChannelApprovalNativePlannedTarget[];
      uncertainTargets?: readonly ChannelApprovalNativePlannedTarget[];
    }): Promise<void> {
      await report(paramsLocal);
    },
    completeRequest(approvalId: string): void {
      clearApprovalRouteEntry(state.selections, approvalId);
      clearApprovalRouteEntry(state.pendingNotices, approvalId);
    },
    async stop(): Promise<void> {
      if (!registered) {
        return;
      }
      state.activeRuntimes.delete(runtimeId);
      for (const entry of Array.from(state.pendingNotices.values())) {
        const selection = state.selections.get(entry.request.id);
        if (selection?.verdicts.has(runtimeId) && !entry.reports.has(runtimeId)) {
          await report({
            request: entry.request,
            approvalKind: entry.approvalKind,
            deliveryPlan: { targets: [], originTarget: null, notifyOriginWhenDmOnly: false },
            deliveredTargets: [],
            skipReason:
              selection.verdicts.get(runtimeId)?.kind === "selected"
                ? "owner-unavailable"
                : "ineligible",
          });
        }
      }
      registered = false;
      state.activeRuntimes.delete(runtimeId);
    },
  };
}

export type ApprovalNativeRouteCoordinator = {
  createReporter: typeof createApprovalNativeRouteReporter;
  hasActiveRuntime: typeof hasActiveApprovalNativeRouteRuntime;
  close: () => void;
};

/** Reads native route activity from the owning Gateway coordinator, else the process default. */
export function hasActiveNativeApprovalRoute(
  coordinator: ApprovalNativeRouteCoordinator | undefined,
  params: Parameters<typeof hasActiveApprovalNativeRouteRuntime>[0],
): boolean {
  return coordinator?.hasActiveRuntime(params) ?? hasActiveApprovalNativeRouteRuntime(params);
}

/** Creates an instance-local route coordinator so Gateway runtimes cannot share account state. */
export function createApprovalNativeRouteCoordinator(): ApprovalNativeRouteCoordinator {
  const state = createApprovalNativeRouteCoordinatorState();
  return {
    createReporter: (params) => createApprovalNativeRouteReporterForState(state, params),
    hasActiveRuntime: (params) => hasActiveApprovalNativeRouteRuntimeForState(state, params),
    close: () => {
      // Closing retires this Gateway-owned coordinator permanently. Delayed channel
      // startup must not repopulate routes belonging to the retired instance.
      state.closed = true;
      for (const approvalId of Array.from(state.pendingNotices.keys())) {
        clearApprovalRouteEntry(state.pendingNotices, approvalId);
      }
      for (const approvalId of Array.from(state.selections.keys())) {
        clearApprovalRouteEntry(state.selections, approvalId);
      }
      state.activeRuntimes.clear();
    },
  };
}
