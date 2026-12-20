// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient, GatewayEventFrame } from "../api/gateway.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../test-helpers/application-context-fixtures.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import type { ApplicationContext } from "./context.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import { campaignSchedule } from "./overlays-update.test-support.ts";
import { createApplicationOverlays } from "./overlays.ts";
import { projectUpdateRunFailure } from "./update-overlay-helpers.ts";
import type { UpdateFailureTriage } from "./update-overlay-helpers.ts";
import { presentUpdateFailureTriage } from "./update-triage.runtime.ts";

const askOpenClaw = vi.hoisted(() =>
  vi.fn(async (_context: unknown, _question: string, _isCurrent?: () => boolean) => {}),
);
// mock-isolation: askOpenClaw owns session creation; triage only phrases the question.
vi.mock("./ask-openclaw.ts", () => ({ askOpenClaw }));

const FAILURE: UpdateFailureTriage = {
  id: "recorded-attempt",
  outcome: "failed",
  banner: { tone: "danger", text: "Build failed" },
  attempt: {
    timestampMs: 1_000,
    status: "error",
    reason: "build-failed",
    installKind: "git",
    beforeVersion: "1.0.0",
    beforeSha: "1111111111111111111111111111111111111111",
    afterVersion: "1.0.0",
    afterSha: "2222222222222222222222222222222222222222",
    failure: { step: "build", detail: "Disk is full" },
  },
};

function createContext(
  request: (method: string) => unknown = vi.fn(),
  methods = ["sessions.create"],
) {
  const { gateway, publish, publishEvent } = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: { request } as unknown as GatewayBrowserClient,
      phase: "connected",
      hello: {
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods, capabilities: [] },
      },
    }),
  );
  const context = { gateway, navigate: vi.fn() } as unknown as ApplicationContext;
  return {
    context,
    setGatewaySnapshot: (patch: Partial<ApplicationGatewaySnapshot>) =>
      publish({ ...gateway.snapshot, ...patch }),
    emitGatewayEvent: (event: Pick<GatewayEventFrame, "event" | "payload">) =>
      publishEvent({ type: "event", ...event } as GatewayEventFrame),
  };
}

function stubStorage() {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
}

afterEach(() => {
  askOpenClaw.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("update triage presentation", () => {
  it("asks OpenClaw with the recorded attempt facts", () => {
    const { context } = createContext();
    const admission = { isCurrent: () => true, admit: vi.fn(() => true) };
    presentUpdateFailureTriage(context, FAILURE, admission);
    const [, question, isCurrent] = askOpenClaw.mock.calls[0]!;
    for (const text of [
      "Disk is full",
      "1".repeat(40),
      "2".repeat(40),
      "Do not retry the update",
    ]) {
      expect(question).toContain(text);
    }
    expect(isCurrent).toBe(admission.isCurrent);
    expect(context.navigate).not.toHaveBeenCalled();
  });

  it("requires explicit diagnosis after a campaign run fails", async () => {
    stubStorage();
    const schedule = campaignSchedule({ state: "applying" });
    let run = createUpdateRunFixture({
      phase: "verifying",
      origin: { campaignId: schedule.campaign.id },
    });
    const request = vi.fn(async (method: string) =>
      method === "update.runs.get"
        ? { run }
        : method === "update.status"
          ? { activeRun: run.status === "running" ? run : null, lastRun: run, schedule }
          : {},
    );
    const { context, emitGatewayEvent } = createContext(request);
    const onUpdateFailure = vi.fn();
    const overlays = createApplicationOverlays(context.gateway, { onUpdateFailure });
    try {
      await overlays.refreshUpdateStatus();
      expect(overlays.snapshot.updateRunning).toBe(true);
      run = {
        ...run,
        phase: "finished",
        status: "failed",
        reason: "restart-unhealthy",
        finishedAtMs: 3_000,
        updatedAtMs: 3_000,
      };
      emitGatewayEvent({ event: "update.run.changed", payload: run });
      expect(overlays.snapshot.diagnosableUpdateFailureId).toBeNull();
      await vi.waitFor(() => expect(overlays.snapshot.updateRun).toEqual(run));
      expect(onUpdateFailure).not.toHaveBeenCalled();
      expect(overlays.snapshot.updateRunning).toBe(false);
      expect(overlays.snapshot.updateSchedule?.campaign?.state).toBe("applying");
      overlays.diagnoseUpdateFailure(run.runId);
      expect(onUpdateFailure).toHaveBeenCalledOnce();
    } finally {
      overlays.dispose();
    }
  });

  it.each(["offline", "missing capability", "read-only", "stale owner"])(
    "does not start a session for %s",
    (boundary) => {
      const { context, setGatewaySnapshot } = createContext(
        vi.fn(),
        boundary === "missing capability" ? [] : ["sessions.create"],
      );
      if (boundary === "offline") {
        setGatewaySnapshot({ phase: "reconnecting" });
      }
      if (boundary === "read-only") {
        setGatewaySnapshot({
          hello: {
            ...context.gateway.snapshot.hello,
            auth: { role: "operator", scopes: ["operator.read"] },
          } as ApplicationGatewaySnapshot["hello"],
        });
      }
      const admission = { isCurrent: () => boundary !== "stale owner", admit: vi.fn(() => true) };
      presentUpdateFailureTriage(context, FAILURE, admission);
      expect(askOpenClaw).not.toHaveBeenCalled();
      if (boundary === "stale owner") {
        expect(context.navigate).not.toHaveBeenCalled();
      } else {
        expect(context.navigate).toHaveBeenCalledExactlyOnceWith("updates");
      }
    },
  );

  it("bounds and redacts the diagnostic question", async () => {
    const { context } = createContext();
    const run = createUpdateRunFixture({
      phase: "finished",
      status: "failed",
      reason: "build-failed",
      finishedAtMs: 1_700_000_000_000,
      before: { version: "2026.9.1", sha: "1".repeat(40) },
      after: { version: "2026.9.2", sha: "2".repeat(40) },
      steps: [
        {
          step: "build",
          status: "failed",
          detail: `Build failed: token=synthetic-secret ${"x".repeat(8_000)}`,
        },
      ],
    });
    const failure = await projectUpdateRunFailure(run);
    if (!failure) {
      throw new Error("Expected a failed run projection");
    }
    presentUpdateFailureTriage(context, failure, { isCurrent: () => true, admit: () => true });
    const question = askOpenClaw.mock.calls[0]![1] as string;
    for (const text of [
      run.runId,
      "2026.9.1",
      "2026.9.2",
      "Build failed",
      "2023-11-14T22:13:20.000Z",
    ]) {
      expect(question).toContain(text);
    }
    expect(question).not.toContain("synthetic-secret");
    expect(question.length).toBeLessThanOrEqual(2_400);
  });
});
