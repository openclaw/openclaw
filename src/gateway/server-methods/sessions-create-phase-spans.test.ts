import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { managedWorktrees } from "../../agents/worktrees/service.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../../infra/diagnostic-events.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { controlUiClient } from "../server.sessions.create.projects.test-support.js";
import { testState } from "../test-helpers.js";
import {
  directSessionReq,
  setupGatewaySessionsHandlerTestHarness,
} from "../test/server-sessions.test-helpers.js";
import { disposeSessionReadContexts } from "./sessions-read-cache.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const diagnosticsWereEnabled = areDiagnosticsEnabledForProcess();
let phases: string[] = [];
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  setDiagnosticsEnabledForProcess(true);
  phases = [];
  unsubscribe = onTrustedInternalDiagnosticEvent(
    (event) => {
      if (event.type === "diagnostic.phase.completed" && event.details?.interval !== true) {
        phases.push(event.name);
      }
    },
    { include: ["diagnostic.phase.completed"] },
  );
});

afterEach(async () => {
  unsubscribe?.();
  setDiagnosticsEnabledForProcess(diagnosticsWereEnabled);
  await disposeSessionReadContexts();
  vi.restoreAllMocks();
  closeOpenClawStateDatabaseForTest();
  testState.agentConfig = undefined;
});

async function createSession(params: Record<string, unknown>) {
  const created = await directSessionReq("sessions.create", params, controlUiClient);
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  await vi.waitFor(() => expect(phases).toContain("sessions.create.projectResolve"));
  await waitForDiagnosticEventsDrained();
}

test("sessions.create reports filesystem root preparation only when it runs", async () => {
  testState.agentConfig = { workspace: tempDirs.make("openclaw-session-phase-workspace-") };
  await createSessionStoreDir();

  await createSession({ key: "agent:main:dashboard:phase-root", agentId: "main", message: "" });
  expect(phases).toContain("sessions.create.filesystemRoot");

  phases = [];
  const key = "agent:main:dashboard:phase-empty-workspace";
  await createSession({
    key,
    agentId: "main",
    message: "",
    worktree: true,
    worktreeSource: "empty",
  });
  const owned = await managedWorktrees.findLiveByOwner("session", key);
  if (owned) {
    await managedWorktrees.remove({
      id: owned.id,
      reason: "test-cleanup",
      allowSnapshotLoss: true,
    });
  }
  expect(phases).not.toContain("sessions.create.filesystemRoot");
});
