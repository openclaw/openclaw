import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createQaGatewayChild,
  seedQaSessionTranscript,
} from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import { startPairedNodeWorkerLifecycleProvider } from "./paired-node-worker-lifecycle-provider.js";
import {
  closeWireServer,
  connectWireClient,
  createPairedNodeWorkerHost,
  createPublishedWireWorkspace,
  createWireWorkspaceSettlementWaiter,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
  type PublishedWireWorkspace,
  type WireGateway,
  wireMessageText,
} from "./paired-node-worker-wire-fixture.js";

const TEST_TIMEOUT_MS = PROOF_TIMEOUT_MS + 180_000;
const SESSION_KEY = "agent:qa:paired-node-worker-rewind-proof";
const SYNTHETIC_INPUT = "Restore this synthetic editor input.";
const BUSY_MARKER = "WIRE-REWIND-BUSY";
type TurnResult = { runId?: string; status?: string; summary?: string };
type Placement = {
  sessionId?: string;
  state?: string;
  environmentId?: string;
  generation?: number;
  activeOwnerEpoch?: number;
  remoteWorkspaceDir?: string;
  workspaceBaseManifestRef?: string;
};
type HistoryMessage = {
  role?: string;
  messageId?: string;
  __openclaw?: { id?: string };
};
type Branch = { leafEntryId?: string; active?: boolean };

describe("paired node worker rewind proof", () => {
  const gatewayOwner = createQaGatewayChild();
  const settlement = createWireWorkspaceSettlementWaiter();
  let provider: Awaited<ReturnType<typeof startPairedNodeWorkerLifecycleProvider>>;
  let gateway: WireGateway;
  let operator: GatewayClient;

  beforeAll(async () => {
    provider = await startPairedNodeWorkerLifecycleProvider([BUSY_MARKER]);
    gateway = await startPairedNodeWorkerGateway({
      owner: gatewayOwner,
      providerBaseUrl: provider.baseUrl,
      useRepoCli: false,
    });
    operator = await connectWireClient({
      gateway,
      role: "operator",
      identity: null,
      onEvent: settlement.onEvent,
    });
    await operator.request("sessions.subscribe", {});
  });

  afterAll(async () => {
    provider?.releaseAll();
    const cleanup = await Promise.allSettled([
      operator?.stopAndWait({ timeoutMs: 2_000 }) ?? Promise.resolve(),
      stopQaGatewayFixture(gatewayOwner),
      provider?.stop() ?? Promise.resolve(),
    ]);
    const failures = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) {
      throw new AggregateError(failures, "paired node rewind proof cleanup failed");
    }
  });

  async function readHistory(): Promise<HistoryMessage[]> {
    const history = await operator.request<{ messages?: HistoryMessage[] }>("chat.history", {
      sessionKey: SESSION_KEY,
      limit: 100,
    });
    return history.messages ?? [];
  }

  async function readPlacement(): Promise<Placement> {
    const described = await operator.request<{
      session: { sessionId?: string; placement?: Placement };
    }>("sessions.describe", { key: SESSION_KEY });
    return {
      sessionId: described.session.sessionId,
      ...described.session.placement,
    };
  }

  async function expectRemoteTurn(marker: string): Promise<void> {
    const runId = `${marker.toLowerCase()}-${Date.now()}`;
    const started = await operator.request<TurnResult>("chat.send", {
      sessionKey: SESSION_KEY,
      message: `Reply exactly: ${marker}`,
      deliver: false,
      idempotencyKey: runId,
    });
    expect(started).toMatchObject({ runId, status: "started" });
    const completed = await operator.request<TurnResult>(
      "agent.wait",
      { runId, timeoutMs: PROOF_TIMEOUT_MS },
      { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
    );
    expect(completed, redactSensitiveText(JSON.stringify(completed))).toMatchObject({
      status: "ok",
    });
    await vi.waitFor(
      async () => {
        const messages = await readHistory();
        expect(
          messages.some(
            (message) => message.role === "assistant" && wireMessageText(message).includes(marker),
          ),
        ).toBe(true);
      },
      { timeout: 30_000, interval: 100 },
    );
  }

  async function expectPlacement(placement: Placement): Promise<void> {
    expect(await readPlacement()).toMatchObject(placement);
  }

  function proofLog(phase: string, detail: unknown): void {
    const sanitized = redactSensitiveText(JSON.stringify(detail))
      .replaceAll(gateway.token, "[gateway-token]")
      .replaceAll(host?.identity.deviceId ?? "[unset-device]", "[device-id]")
      .replaceAll(gateway.runtimeEnv.OPENCLAW_STATE_DIR ?? "[unset-state]", "[state-dir]");
    process.stdout.write(`[rewind-proof] ${phase}: ${sanitized}
`);
  }

  let host: PairedNodeWorkerHost | undefined;
  let published: PublishedWireWorkspace | undefined;

  it(
    "rewinds and switches retained branches without moving an idle or busy paired worker",
    { timeout: TEST_TIMEOUT_MS },
    async (context) => {
      await runQaGatewayTestFixture(
        context,
        async ({ createTempDir }) => {
          try {
            const root = createTempDir("paired-node-rewind-proof-");
            published = await createPublishedWireWorkspace(root);
            host = await createPairedNodeWorkerHost({
              gateway,
              operator,
              root,
              workspaceQuiescence: true,
            });
            const created = await operator.request<{
              sessionId?: string;
              entry?: { sessionId?: string };
            }>("sessions.create", {
              key: SESSION_KEY,
              agentId: "qa",
              worktree: true,
              worktreeName: "paired-node-rewind-proof",
              worktreeBaseRef: "main",
              cwd: published.source,
            });
            const sessionId =
              created.sessionId ?? created.entry?.sessionId ?? (await readPlacement()).sessionId;
            expect(sessionId).toEqual(expect.any(String));
            const now = Date.now();
            await seedQaSessionTranscript(
              { gateway },
              {
                sessionId: sessionId!,
                sessionKey: SESSION_KEY,
                updatedAt: now,
                mode: "append",
                messages: [
                  { role: "user", text: SYNTHETIC_INPUT, timestamp: now - 2_000 },
                  { role: "assistant", text: "Synthetic history answer.", timestamp: now - 1_000 },
                ],
              },
            );
            await vi.waitFor(
              async () => {
                const seeded = await readHistory();
                expect(
                  seeded.some(
                    (message) =>
                      message.role === "user" && wireMessageText(message) === SYNTHETIC_INPUT,
                  ),
                  redactSensitiveText(JSON.stringify(seeded)),
                ).toBe(true);
              },
              { timeout: 15_000, interval: 100 },
            );
            const dispatched = (await gateway.call(
              "sessions.dispatch",
              { key: SESSION_KEY, deviceId: host.identity.deviceId },
              { timeoutMs: PROOF_TIMEOUT_MS },
            )) as { placement?: Placement };
            expect(dispatched.placement).toMatchObject({
              state: "active",
              environmentId: expect.stringMatching(/^worker:/u),
              generation: expect.any(Number),
              activeOwnerEpoch: expect.any(Number),
              remoteWorkspaceDir: expect.any(String),
            });
            const placement = {
              sessionId,
              state: "active",
              environmentId: dispatched.placement!.environmentId,
              generation: dispatched.placement!.generation,
              activeOwnerEpoch: dispatched.placement!.activeOwnerEpoch,
              remoteWorkspaceDir: dispatched.placement!.remoteWorkspaceDir,
              workspaceBaseManifestRef: dispatched.placement!.workspaceBaseManifestRef,
            } satisfies Placement;
            await expectRemoteTurn("WIRE-REWIND-BEFORE");
            await expectPlacement(placement);

            const before = await readHistory();
            const rewindMessage = before.find(
              (message) => message.role === "user" && wireMessageText(message) === SYNTHETIC_INPUT,
            );
            const rewindEntryId = rewindMessage?.messageId ?? rewindMessage?.["__openclaw"]?.id;
            expect(rewindEntryId, redactSensitiveText(JSON.stringify(before))).toEqual(
              expect.any(String),
            );
            const rewind = await operator.request<{ editorText?: string }>("sessions.rewind", {
              sessionKey: SESSION_KEY,
              entryId: rewindEntryId,
            });
            expect(rewind).toEqual({ editorText: SYNTHETIC_INPUT });
            const rewoundHistory = await readHistory();
            expect(
              rewoundHistory.filter((message) => message.role === "user").map(wireMessageText),
            ).not.toContain(SYNTHETIC_INPUT);
            expect(
              rewoundHistory.filter((message) => message.role === "user").map(wireMessageText),
            ).not.toContain("Reply exactly: WIRE-REWIND-BEFORE");
            expect(rewoundHistory.map((message) => message.role)).not.toContain("tool");
            await expectPlacement(placement);
            proofLog("idle rewind", {
              rpc: "sessions.rewind",
              editorText: rewind.editorText,
              entryId: rewindEntryId,
              placement,
            });
            await expectRemoteTurn("WIRE-REWIND-AFTER");
            await expectPlacement(placement);

            const branchesBefore = await operator.request<{ branches?: Branch[] }>(
              "sessions.branches.list",
              { sessionKey: SESSION_KEY },
            );
            const alternate = branchesBefore.branches?.find(
              (branch) => branch.active === false && branch.leafEntryId,
            );
            expect(alternate?.leafEntryId).toEqual(expect.any(String));
            const switchResult = await operator.request("sessions.branches.switch", {
              sessionKey: SESSION_KEY,
              leafEntryId: alternate!.leafEntryId,
            });
            expect(switchResult).toEqual({});
            const branchesAfter = await operator.request<{ branches?: Branch[] }>(
              "sessions.branches.list",
              { sessionKey: SESSION_KEY },
            );
            expect(branchesAfter.branches).toContainEqual(
              expect.objectContaining({
                leafEntryId: alternate!.leafEntryId,
                active: true,
              }),
            );
            await expectPlacement(placement);
            proofLog("idle branch switch", {
              rpc: "sessions.branches.switch",
              leafEntryId: alternate!.leafEntryId,
              branches: branchesAfter.branches,
              placement,
            });
            await expectRemoteTurn("WIRE-BRANCH-AFTER");
            await expectPlacement(placement);

            const retained = await operator.request<{ branches?: Branch[] }>(
              "sessions.branches.list",
              { sessionKey: SESSION_KEY },
            );
            const retainedAlternate = retained.branches?.find(
              (branch) => branch.active === false && branch.leafEntryId,
            );
            expect(retainedAlternate?.leafEntryId).toEqual(expect.any(String));
            const busyRunId = `wire-rewind-busy-${Date.now()}`;
            const started = await operator.request<TurnResult>("chat.send", {
              sessionKey: SESSION_KEY,
              message: `Reply exactly: ${BUSY_MARKER}`,
              deliver: false,
              idempotencyKey: busyRunId,
            });
            expect(started).toMatchObject({ runId: busyRunId, status: "started" });
            await provider.waitForHeld(BUSY_MARKER);
            await expect(
              operator.request("sessions.rewind", {
                sessionKey: SESSION_KEY,
                entryId: rewindEntryId,
              }),
            ).rejects.toThrow("Rewind is unavailable while the agent is working.");
            await expectPlacement(placement);
            await expect(
              operator.request("sessions.branches.switch", {
                sessionKey: SESSION_KEY,
                leafEntryId: retainedAlternate!.leafEntryId,
              }),
            ).rejects.toThrow("Branch switch is unavailable while the agent is working.");
            await expectPlacement(placement);
            proofLog("busy refusals", {
              rewind: "Rewind is unavailable while the agent is working.",
              switch: "Branch switch is unavailable while the agent is working.",
              placement,
            });
            provider.release(BUSY_MARKER);
            const completed = await operator.request<TurnResult>(
              "agent.wait",
              { runId: busyRunId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
            );
            expect(completed).toMatchObject({ status: "ok" });
            await expectPlacement(placement);
            const retry = await operator.request("sessions.branches.switch", {
              sessionKey: SESSION_KEY,
              leafEntryId: retainedAlternate!.leafEntryId,
            });
            expect(retry).toEqual({});
            await expectPlacement(placement);
            await expectRemoteTurn("WIRE-REWIND-FINAL");
            await expectPlacement(placement);
            await settlement.wait(operator, SESSION_KEY, context.signal);
            expect(host.invokeErrors).toEqual([]);
            proofLog("settled retry", {
              rpc: "sessions.branches.switch",
              status: "ok",
              finalTurn: "WIRE-REWIND-FINAL",
              placement: await readPlacement(),
            });
          } catch (error) {
            process.stderr.write(
              `Paired node rewind proof failed; Gateway log tail:
${redactSensitiveText(gateway?.logs().slice(-12_000) ?? "Gateway did not start")}
`,
            );
            throw error;
          }
        },
        async () => {
          provider.releaseAll();
          const cleanup = await Promise.allSettled([
            host?.stop() ?? Promise.resolve(),
            published ? closeWireServer(published.server) : Promise.resolve(),
          ]);
          const failures = cleanup.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (failures.length) {
            throw new AggregateError(failures, "paired node rewind proof cleanup failed");
          }
        },
      );
    },
  );
});
