import { vi } from "vitest";
import { WorktreeGcProgress } from "../agents/worktrees/gc-progress.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as hostIoPressure from "../infra/host-io-pressure.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createSnapshotManager } from "./channel-health-monitor.test-support.js";
import type { HealthSummary } from "./health/types.js";
import * as scratchMaintenance from "./scratch-maintenance-custody.js";
import { createChatRunState } from "./server-chat-state.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import * as localWorkspaceGc from "./worker-environments/local-workspace-gc.js";

export function createGatewayMaintenanceStateForTest(params?: {
  healthSummary?: HealthSummary;
  healthVersion?: number;
  presenceVersion?: number;
  restartRunningChannels?: (shouldContinue: () => boolean) => Promise<boolean>;
}) {
  const config: OpenClawConfig = {
    session: { maintenance: { coldStorage: { enabled: false } } },
  };
  const chatRunState = createChatRunState();
  const worktreeGcResult = new WorktreeGcProgress().result;
  const worktreeGc = vi.spyOn(managedWorktrees, "gc").mockResolvedValue(worktreeGcResult);
  vi.spyOn(managedWorktrees, "collectArtifacts").mockResolvedValue(worktreeGcResult);
  vi.spyOn(hostIoPressure, "createHostIoPressureProbe").mockReturnValue(async () => false);
  vi.spyOn(hostIoPressure, "createBtrfsReservationProbe").mockReturnValue(async () => false);
  vi.spyOn(managedWorktrees, "maintainGit").mockResolvedValue(undefined);
  vi.spyOn(localWorkspaceGc, "sweepLocalWorkspaceManifests").mockResolvedValue(undefined);
  vi.spyOn(scratchMaintenance, "prepareScratchMaintenanceTargets").mockResolvedValue({
    targets: [],
    release: () => {},
  });
  return {
    worktreeGc,
    worktreeGcResult,
    scheduler: createTestGatewayScheduler("fake-timers"),
    clients: new Set<GatewayClient>(),
    broadcast: () => {},
    nodeSendToAllSubscribed: () => {},
    getPresenceVersion: () => params?.presenceVersion ?? 1,
    getHealthVersion: () => params?.healthVersion ?? 1,
    refreshGatewayHealthSnapshot: async () =>
      params?.healthSummary ?? ({ ok: true } as HealthSummary),
    logHealth: { info: () => {}, error: () => {} },
    channelManager: createSnapshotManager(
      { discord: { default: { running: true } } },
      { captureAccountRestart: () => params?.restartRunningChannels ?? (async () => true) },
    ),
    activeWorkInspectors: {},
    refreshPresence: () => {},
    resetEventLoopHealth: () => {},
    dedupe: new Map(),
    chatRunState,
    removeChatRun: () => undefined,
    agentRunSeq: new Map(),
    nodeSendToSession: () => {},
    getRuntimeConfig: () => config,
    runDeliveryQueueMediaGc: async () => undefined,
  };
}
