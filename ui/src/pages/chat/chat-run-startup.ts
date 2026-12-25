import type { ChatRunStartupPhase } from "../../../../packages/gateway-protocol/src/index.js";
import type { WorkerEnvironmentStartStatus } from "../../../../packages/gateway-protocol/src/schema/environments.js";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerNewSessionRuntimeEnglish } from "../../i18n/locales/en-new-session-runtime.ts";

registerChatComposerEnglish();

registerNewSessionRuntimeEnglish();

export type { ChatRunStartupPhase } from "../../../../packages/gateway-protocol/src/index.js";

export type ChatRunStartupState =
  | {
      state: "status";
      runId: string;
      phase: ChatRunStartupPhase;
      waitReason?: "response" | "slot" | "device";
      fallbackModel?: string;
      fallbackCause?: { route: string; reason: string };
      seq?: number;
    }
  | {
      state: "status";
      runId: string;
      phase: "answer" | "finishing";
      fallbackModel?: never;
      fallbackCause?: never;
      seq?: number;
    }
  | {
      state: "status";
      runId: string;
      phase: "retrying" | "fallback";
      fallbackModel?: string;
      fallbackCause?: { route: string; reason: string };
      retryAt?: number;
      seq: number;
    }
  | { state: "activity"; runId: string; seq?: number };

export type ChatRunStartupStatus = Extract<ChatRunStartupState, { state: "status" }>;

export function isChatRunRecoveryStatus(status: ChatRunStartupState | null | undefined): boolean {
  return status?.state === "status" && (status.phase === "retrying" || status.phase === "fallback");
}

export function reconcileChatRunStartup(
  host: { chatRunId?: string | null; chatRunStartup?: ChatRunStartupState | null },
  next: ChatRunStartupState,
): void {
  if (host.chatRunId !== next.runId) {
    return;
  }
  const current = host.chatRunStartup;
  const addsDeviceWait =
    current?.state === "status" &&
    current.phase === "provisioning_environment" &&
    next.state === "status" &&
    next.phase === "provisioning_environment" &&
    next.waitReason === "device" &&
    next.seq === current.seq;
  if (current?.runId === next.runId) {
    const nextIsStatus = next.state === "status";
    const currentIsStatus = current.state === "status";
    const isModelWaitTransition =
      nextIsStatus &&
      (next.phase === "waiting_for_model" ||
        (next.phase === "starting_model" &&
          currentIsStatus &&
          current.phase === "waiting_for_model"));
    if (
      currentIsStatus &&
      next.seq === undefined &&
      (current.phase === "finishing" ||
        (current.phase === "answer" && (!nextIsStatus || next.phase !== "finishing")))
    ) {
      return;
    }
    if (
      (nextIsStatus &&
        next.phase !== "finishing" &&
        next.phase !== "answer" &&
        !isModelWaitTransition &&
        !isChatRunRecoveryStatus(next) &&
        (!currentIsStatus || current.phase === "answer")) ||
      (currentIsStatus &&
        current.phase === "starting_model" &&
        nextIsStatus &&
        isChatRunStartupPhase(next.phase) &&
        next.phase !== "starting_model" &&
        next.phase !== "waiting_for_model") ||
      (current.seq !== undefined &&
        (next.seq === undefined
          ? nextIsStatus && next.phase !== "answer" && next.phase !== "finishing"
          : next.seq <= current.seq && !addsDeviceWait))
    ) {
      return;
    }
    if (
      currentIsStatus &&
      (current.fallbackModel || current.fallbackCause) &&
      nextIsStatus &&
      (next.phase === "waiting_for_model" || next.phase === "starting_model")
    ) {
      host.chatRunStartup = {
        ...next,
        fallbackModel: current.fallbackModel,
        fallbackCause: current.fallbackCause,
      };
      return;
    }
    if (next.seq === undefined && current.seq !== undefined) {
      host.chatRunStartup = { ...next, seq: current.seq };
      return;
    }
  }
  host.chatRunStartup = next;
}

const STARTUP_LABEL_KEYS = {
  waiting_for_state: "chat.startupStatus.waitingForState",
  preparing_workspace: "chat.startupStatus.preparingWorkspace",
  naming_worktree: "chat.startupStatus.namingWorktree",
  preparing_worktree_base: "chat.startupStatus.updatingRepository",
  creating_worktree: "chat.startupStatus.creatingWorktree",
  running_setup: "chat.startupStatus.runningSetup",
  provisioning_environment: "chat.startupStatus.provisioningEnvironment",
  preparing_context: "chat.startupStatus.preparingContext",
  memory_flushing: "chat.startupStatus.memoryFlushing",
  starting_model: "chat.startupStatus.startingModel",
  waiting_for_model: "chat.startupStatus.waitingForLocalModel",
} as const satisfies Record<ChatRunStartupPhase, Parameters<typeof t>[0]>;

export function isChatRunStartupPhase(value: unknown): value is ChatRunStartupPhase {
  return typeof value === "string" && Object.hasOwn(STARTUP_LABEL_KEYS, value);
}

export function chatStartupStatusLabel(
  run: ChatRunStartupStatus | null | undefined,
  placement: ApplicationPlacementStartupStatus | null | undefined,
  environmentStartStatus: WorkerEnvironmentStartStatus | undefined = placement?.startStatus,
): string | undefined {
  if (run?.phase === "provisioning_environment" && run.waitReason === "device") {
    return t("chat.startupStatus.waitingForDevice");
  }
  const startStatus = environmentStartStatus;
  if (
    startStatus &&
    placement?.phase !== "reconnecting" &&
    (!run || run.phase === "provisioning_environment")
  ) {
    if (startStatus.phase === "saving") {
      return t("chat.startupStatus.savingSnapshot");
    }
    if (startStatus.startupPhase) {
      return t(`chat.startupStatus.${startStatus.startupPhase}`);
    }
    if (startStatus.mode === "snapshot") {
      return t("chat.startupStatus.startingFromSnapshot");
    }
    if (startStatus.phase === "preparing") {
      return t("chat.startupStatus.preparingCloudEnvironment");
    }
  }
  if (run) {
    if (run.phase === "waiting_for_model" && run.waitReason === "slot") {
      return t("chat.startupStatus.waitingForModelSlot");
    }
    if (run.phase === "finishing" || run.phase === "answer") {
      return undefined;
    }
    if (run.phase === "retrying") {
      return t("chat.recovery.retrying");
    }
    if (run.phase === "fallback") {
      return t("chat.recovery.tryingFallback");
    }
    return t(STARTUP_LABEL_KEYS[run.phase]);
  }
  switch (placement?.phase) {
    case "reconnecting":
      return t("connection.reconnecting");
    case "pending":
    case "requested":
    case "provisioning":
      return t("chat.startupStatus.provisioningEnvironment");
    case "syncing":
      return t("chat.startupStatus.preparingWorkspace");
    case "starting":
      return t("newSession.starting");
    default:
      return undefined;
  }
}

export function activeChatRunStartupStatus(
  startup: ChatRunStartupState | null | undefined,
): ChatRunStartupStatus | null {
  return startup?.state === "status" ? startup : null;
}
