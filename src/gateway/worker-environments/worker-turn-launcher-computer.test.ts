import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import { abortable } from "../../agents/embedded-agent-runner/run/abortable.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { FailoverError, resolveModelFallbackError } from "../../agents/failover-error.js";
import { runWithModelFallback } from "../../agents/model-fallback-runner.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { installSessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import { resolveSessionPlacementComputer } from "../../agents/session-placement-computer.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import {
  attachErrorDiagnostic,
  formatErrorMessageForDisplay,
} from "../../infra/error-diagnostics.js";
import { saveMediaBuffer } from "../../media/store.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import type { PreparedWorkerComputer } from "./computer-transport.js";
import * as skillTransfer from "./skill-resource-transfer.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  createLauncher,
  expectUncalled,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import * as fx from "./worker-turn-launcher.test-support.js";

afterAll(closeStateDatabaseForTest);

const readGitHubFact = vi.hoisted(() => vi.fn());
// mock-isolation: Remote-exec turns consume facts without starting identity discovery.
vi.mock("../github-publication-discovery.js", () => ({
  readGitHubPublicationFact: readGitHubFact,
}));

const primaryModes = [
  "provider",
  "overload",
  "http-507",
  "abort",
  "timeout",
  "returned",
  "returned-abort",
  "returned-timeout",
  "returned-success",
] as const;
const remoteCase = (
  label: string,
  nodeDeviceId: string | undefined,
  providerId = "device",
  overrides: {
    primary?: (typeof primaryModes)[number];
    closeFails?: boolean;
    pauseSkillCleanup?: boolean;
  } = {},
) => ({ label, nodeDeviceId, providerId, closeFails: false, ...overrides });

function environmentFor(
  tunnel: WorkerTunnelHandle,
  overrides: Partial<fx.WorkerTurnEnvironmentService> = {},
): fx.WorkerTurnEnvironmentService {
  return {
    ...fx.unusedEnvironments(),
    get: vi.fn(fx.attachedEnvironment),
    acquireTurnCredential: vi.fn(async () => fx.credential()),
    startTunnel: vi.fn(async () => tunnel),
    ...overrides,
  };
}

describe("remote-exec computer and settlement", () => {
  beforeEach(async () => {
    await fx.setupWorkerTurnLauncherTest();
    readGitHubFact.mockReset().mockReturnValue({ available: false });
  });
  afterEach(() => fx.cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));

  it.each([{ prepared: true }, { prepared: false }])(
    "binds a prepared computer to the local run only while it is active (prepared: $prepared)",
    async ({ prepared }) => {
      await fx.seedActivePlacement();
      const computer = fx.computerDescriptor("worker-desktop");
      const transport = { resolveNode: async () => computer, invoke: vi.fn() };
      const bind = vi.fn(() => transport);
      const close = vi.fn(async () => {});
      const prepareComputer = vi.fn(async () =>
        prepared ? { descriptor: computer, bind, close } : undefined,
      );
      const tunnel = fx.createRemoteExecTunnel();
      const environments = environmentFor(tunnel, {
        acquireTurnCredential: fx.unusedEnvironments().acquireTurnCredential,
        prepareComputer,
      });
      const provider = createLauncher({ environments });
      const run = createOperationalRunInstanceRef("run-computer");
      const runLocal = vi.fn(async () => {
        expect(prepareComputer).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ runId: "run-computer", sessionId: fx.SESSION_ID }),
        );
        expect(resolveSessionPlacementComputer(run)).toBe(prepared ? transport : null);
        expect(
          resolveSessionPlacementComputer(createOperationalRunInstanceRef("other-run")),
        ).toBeNull();
        expect(close).not.toHaveBeenCalled();
        return { payloads: [{ text: "computer turn" }], meta: { durationMs: 1 } };
      });
      const input = { ...fx.turn("run-computer"), toolsAllow: ["computer"] };
      try {
        await expect(
          provider.executeTurn(runIdentity("run-computer"), input, runLocal),
        ).resolves.toMatchObject({ payloads: [{ text: "computer turn" }] });
      } finally {
        input.preparedRunAdmission.close();
      }
      expect(runLocal).toHaveBeenCalledOnce();
      expect(bind).toHaveBeenCalledTimes(prepared ? 1 : 0);
      expect(close).toHaveBeenCalledTimes(prepared ? 1 : 0);
      if (prepared) {
        expect(close).toHaveBeenCalledWith("turn-complete");
      }
      expect(resolveSessionPlacementComputer(run)).toBeUndefined();
      expect(tunnel.reconcileWorkspace).toHaveBeenCalledTimes(2);
      expectUncalled(environments.acquireTurnCredential);
      expect(fx.placements.get(fx.SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    },
  );

  it.each([
    remoteCase("SSH", undefined, "fake"),
    remoteCase("paired-device", "paired-node-1"),
    remoteCase("cloud-node", "cloud-node-1", "crabbox"),
    remoteCase("cloud-node", "cloud-node-1", "crabbox", { closeFails: true }),
    remoteCase("paused skill cleanup", "paired-node-1", "device", { pauseSkillCleanup: true }),
    ...primaryModes.flatMap((primary) =>
      (primary.startsWith("returned") ? [true] : [false, true]).map((closeFails) =>
        remoteCase(primary, "paired-node-1", "device", { primary, closeFails }),
      ),
    ),
  ])(
    "settles $label remote-exec output and restores attachment prompts before cleanup (close fails: $closeFails)",
    async ({ nodeDeviceId, providerId, closeFails, primary, pauseSkillCleanup }) => {
      const returnedInterruption = primary === "returned-abort" || primary === "returned-timeout";
      const returnedError = {
        kind: "incomplete_turn" as const,
        message: "recorded primary failure",
        fallbackSafe: true,
      };
      const localResult: EmbeddedAgentRunResult = {
        payloads: [
          primary === "returned"
            ? { text: returnedError.message, isError: true }
            : { text: "local remote reply" },
        ],
        meta: { durationMs: 17 },
      };
      if (returnedInterruption || primary === "returned-success") {
        localResult.didSendViaMessagingTool = true;
        localResult.messagingToolSentTexts = ["already delivered"];
      }
      if (primary === "returned") {
        Object.assign(localResult.meta, {
          error: returnedError,
          replayInvalid: false,
          livenessState: "blocked",
          toolSummary: { calls: 1, tools: ["computer"], failures: 1 },
        });
      }
      if (returnedInterruption) {
        Object.assign(localResult.meta, {
          aborted: true,
          replayInvalid: true,
          providerStarted: true,
          stopReason: primary === "returned-timeout" ? "timeout" : "aborted",
        });
        if (primary === "returned-timeout") {
          localResult.meta.timeoutPhase = "provider";
        }
      }
      const providerFailure =
        primary === "provider"
          ? ({ reason: "auth", status: 401 } as const)
          : primary === "overload"
            ? ({ reason: "overloaded", status: 503 } as const)
            : primary === "http-507"
              ? ({ reason: "server_error", status: 507 } as const)
              : undefined;
      const primaryError = providerFailure
        ? primary === "http-507"
          ? Object.assign(new Error("provider request failed"), { status: 507 })
          : new FailoverError("provider failed", providerFailure)
        : primary === "abort"
          ? createAgentRunDirectAbortError("rpc")
          : primary === "timeout"
            ? await abortable(
                AbortSignal.abort(new DOMException("turn timed out", "TimeoutError")),
                Promise.resolve(),
              ).catch((error: unknown) => {
                if (!(error instanceof Error)) {
                  throw error;
                }
                return error;
              })
            : undefined;
      if (primaryError) {
        attachErrorDiagnostic(primaryError, "original provider diagnostic");
        Object.freeze(primaryError);
      }
      const remote = path.join(await realpath(fx.root), "remote");
      await mkdir(remote);
      const bytes = Buffer.from("remote attachment");
      const saved = await saveMediaBuffer(bytes, "text/plain", "inbound", bytes.length, "note.txt");
      const inputTurn = {
        ...fx.turn("run-remote-exec"),
        transcriptPrompt: "Canonical transcript request",
        media: [{ path: saved.path, contentType: "text/plain" }],
      };
      const originalPrompt = inputTurn.prompt;
      const expectRestoredPrompts = () =>
        expect(inputTurn).toMatchObject({
          prompt: originalPrompt,
          transcriptPrompt: "Canonical transcript request",
        });
      await fx.seedActivePlacement("remote-exec", remote);
      const order: string[] = [];
      let quiescenceCalls = 0;
      let reconciliationCalls = 0;
      const tunnel: WorkerTunnelHandle = fx.createRemoteExecTunnel({
        runWorkspaceCommand: async (command) =>
          await runCommandWithTimeout([...command.argv], {
            cwd: remote,
            input: command.input,
            timeoutMs: 5_000,
            signal: command.signal,
          }),
        quiesceWorkspace: vi.fn(async () => {
          const phase = quiescenceCalls++ === 0 ? "pre-turn" : "completed-turn";
          order.push(`${phase}:quiesce`);
          return {
            assertActive: vi.fn(async () => {}),
            resume: vi.fn(async () => {
              order.push(`${phase}:resume`);
            }),
          };
        }),
        syncWorkspace: vi.fn(),
        reconcileWorkspace: vi.fn(async (request) => {
          const phase = reconciliationCalls++ === 0 ? "pre-turn" : "completed-turn";
          order.push(`${phase}:reconcile`);
          return fx.reconcileUnchangedLocalWorkspace(request);
        }),
      });
      const secret = ["synthetic", "cleanup", "credential"].join("-");
      const cleanupDetail = `native close failed: HTTP 401 request timed out Authorization: Bearer ${secret} ${"x".repeat(3000)}`;
      const cleanupError = new AggregateError([new Error(cleanupDetail)], "computer close failed");
      const closeComputer = vi.fn(async () => {
        expectRestoredPrompts();
        order.push("close");
        if (closeFails) {
          throw cleanupError;
        }
      });
      const computer: PreparedWorkerComputer = {
        descriptor: fx.computerDescriptor(nodeDeviceId ?? "unused-ssh-node"),
        bind: () => {
          throw new Error("unexpected computer binding");
        },
        close: closeComputer,
      };
      const environments = environmentFor(tunnel, {
        get: vi.fn(() =>
          nodeDeviceId
            ? { ...fx.attachedEnvironment(), providerId, nodeDeviceId, sshEndpoint: null }
            : fx.attachedEnvironment(),
        ),
        acquireTurnCredential: fx.unusedEnvironments().acquireTurnCredential,
        prepareComputer: vi.fn(async () => (nodeDeviceId ? computer : undefined)),
      });
      const provider = createLauncher({ environments });
      const selection = {
        cfg: {},
        manifestPlugins: [],
        provider: "fixture-provider",
        model: "fixture-model",
        fallbacksOverride: ["fixture-next/fixture-model"],
      };
      const successorGate = vi.spyOn(provider, "assertCompactionSuccessorAllowed");
      let retainedNodeAuthority: (() => void) | undefined;
      const runLocal = vi.fn(() =>
        fx.withWorkerCompactionAdoption("run-remote-exec", async (adopt) => {
          order.push("local");
          expect(inputTurn.prompt).toContain(`${originalPrompt}\n\nCurrent attachment originals`);
          expect(inputTurn.transcriptPrompt).toBe("Canonical transcript request");
          const placementBefore = fx.placements.get(fx.SESSION_ID);
          const entryBefore = loadSessionEntry(fx.sessionTarget);
          expect(placementBefore?.turnClaim).toMatchObject({
            owner: "local",
            runId: "run-remote-exec",
          });
          await expect(adopt(fx.SESSION_ID)).resolves.toBeUndefined();
          expect(successorGate).not.toHaveBeenCalled();
          await expect(adopt("session-remote-successor")).rejects.toThrow(
            /worker placement.*same session ID/u,
          );
          expect(fx.placements.get(fx.SESSION_ID)).toEqual(placementBefore);
          expect(loadSessionEntry(fx.sessionTarget)).toEqual(entryBefore);
          expect(await fx.placements.getAsync("session-remote-successor")).toBeUndefined();
          if (nodeDeviceId) {
            const assertCurrent = getPluginRuntimeGatewayRequestScope()?.assertNodeExecutionCurrent;
            expect(assertCurrent).toBeTypeOf("function");
            const request = {
              runId: "run-remote-exec",
              agentId: "main",
              nodeId: nodeDeviceId,
              workspace: {
                workspaceDir: remote,
                environmentId: fx.ENVIRONMENT_ID,
                sessionId: fx.SESSION_ID,
                sessionKey: fx.SESSION_KEY,
                ownerEpoch: fx.OWNER_EPOCH,
              },
            };
            retainedNodeAuthority = () => assertCurrent!(request);
            retainedNodeAuthority();
            for (const changed of [
              { ...request, runId: "other" },
              { ...request, nodeId: "other" },
              ...[
                { ownerEpoch: fx.OWNER_EPOCH + 1 },
                { environmentId: "other" },
                { sessionId: "other" },
                { workspaceDir: "/other" },
              ].map((workspace) =>
                Object.assign({}, request, {
                  workspace: Object.assign({}, request.workspace, workspace),
                }),
              ),
            ]) {
              expect(() => assertCurrent!(changed)).toThrow("placement changed");
            }
            const original = environments.get(fx.ENVIRONMENT_ID)!;
            if (original.state !== "attached") {
              throw new Error("expected an attached environment");
            }
            for (const changed of [
              { ...original, nodeDeviceId: "replacement" },
              { ...original, leaseId: "replacement" },
            ]) {
              vi.mocked(environments.get).mockReturnValueOnce(changed);
              await Promise.resolve();
              expect(retainedNodeAuthority).toThrow("placement changed");
            }
          }
          if (primaryError) {
            throw primaryError;
          }
          return localResult;
        }),
      );
      const resourceCleanup = pauseSkillCleanup
        ? { entered: createDeferred(), release: createDeferred() }
        : undefined;
      const skillCleanupError = new Error("synthetic security cleanup failure");
      const snapshot = { skills: [], resolvedSkills: [], discoverySkills: [], prompt: "" };
      const transfer = resourceCleanup
        ? vi.spyOn(skillTransfer, "transferSkillResources").mockResolvedValue({
            source: snapshot,
            snapshot,
            mounts: [],
            assertCurrent: () => {},
            cleanup: async () => {
              resourceCleanup.entered.resolve();
              await resourceCleanup.release.promise;
              throw skillCleanupError;
            },
          })
        : undefined;
      const uninstall = installSessionPlacementAdmissionProvider(provider);
      const operation = provider.executeTurn(runIdentity("run-remote-exec"), inputTurn, runLocal);
      try {
        if (resourceCleanup) {
          await resourceCleanup.entered.promise;
          expect(fx.placements.get(fx.SESSION_ID)?.turnClaim).not.toBeNull();
          expect(retainedNodeAuthority).toThrow("placement changed");
          expect(closeComputer).not.toHaveBeenCalled();
          resourceCleanup.release.resolve();
          await expect(operation).rejects.toBe(skillCleanupError);
        } else if (primaryError) {
          const failure = await operation.catch((error: unknown) => error);
          expect(failure).toBe(primaryError);
          const display = formatErrorMessageForDisplay(failure);
          expect(display).toContain("original provider diagnostic");
          if (closeFails) {
            expect.soft(display).toContain("computer close failed | native close failed");
          }
          expect(display).not.toContain(secret);
          if (providerFailure) {
            expect(primaryError).toMatchObject(
              primary === "http-507" ? { status: providerFailure.status } : providerFailure,
            );
            expect.soft(resolveModelFallbackError(failure)).toEqual({
              kind: closeFails ? "terminal" : "failover",
              error:
                closeFails || primary !== "http-507"
                  ? primaryError
                  : expect.objectContaining(providerFailure),
            });
          }
          const failures = [
            failure,
            ...(providerFailure && closeFails
              ? [
                  new Error("outer failure", { cause: failure }),
                  new AggregateError([failure], "outer aggregate"),
                ]
              : []),
          ];
          for (const error of failures) {
            const run = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(localResult);
            const fallback = runWithModelFallback({
              ...selection,
              cfg: undefined,
              run,
            });
            if (providerFailure && !closeFails) {
              await expect(fallback).resolves.toMatchObject({
                outcome: "completed",
                result: localResult,
                attempts: [providerFailure],
              });
              expect(run).toHaveBeenCalledTimes(2);
            } else {
              await expect(fallback).rejects.toBe(error);
              expect(run).toHaveBeenCalledOnce();
            }
          }
        } else {
          const result = await operation;
          if (!closeFails) {
            expect(result).toBe(localResult);
          } else {
            const prefix = "Computer cleanup also failed: ";
            const diagnostic = result.payloads?.at(-1);
            expect(diagnostic).toMatchObject({
              isError: true,
              text: expect.stringContaining(`${prefix}computer close failed | native close failed`),
            });
            expect(diagnostic?.text?.length).toBeLessThanOrEqual(prefix.length + 1024);
            expect(result.meta.error).toMatchObject({
              kind: localResult.meta.error?.kind ?? "incomplete_turn",
              fallbackSafe: false,
            });
            expect(result.meta.error?.message).toContain(diagnostic?.text);
            if (localResult.meta.error) {
              expect(result.meta.error?.message).toContain(localResult.meta.error.message);
            }
            expect(result).toEqual({
              ...localResult,
              payloads: [...(localResult.payloads ?? []), diagnostic],
              meta: { ...localResult.meta, error: result.meta.error, replayInvalid: true },
            });
            expect(JSON.stringify(result)).not.toContain(secret);
            const runCandidate = vi.fn(async () => result);
            const entry = await runEmbeddedAgentEntry({
              selection,
              identity: { runId: "settlement-entry", agentId: "main", sessionId: fx.SESSION_ID },
              harness: {
                workspaceDir: fx.root,
                sessionKey: fx.SESSION_KEY,
                preparation: { kind: "direct" },
                resolveRuntimeOverride: () => "openclaw",
              },
              behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
              sessionOverride: { kind: "preserve" },
              runCandidate,
            });
            expect(runCandidate).toHaveBeenCalledOnce();
            expect(entry.attempts).toEqual([]);
            expect(entry.terminal).toMatchObject({
              outcome: { status: primary === "returned-timeout" ? "timeout" : "error" },
              metadata: { replayInvalid: true },
            });
            if (returnedInterruption) {
              expect(entry.terminal.metadata).toMatchObject({
                aborted: true,
                stopReason: localResult.meta.stopReason,
              });
            }
          }
        }
      } finally {
        resourceCleanup?.release.resolve();
        await operation.catch(() => undefined);
        transfer?.mockRestore();
        uninstall();
        inputTurn.preparedRunAdmission.close();
      }
      expectRestoredPrompts();
      expect(closeComputer).toHaveBeenCalledTimes(nodeDeviceId ? 1 : 0);
      expect(order).toEqual([
        "pre-turn:quiesce",
        "pre-turn:reconcile",
        "pre-turn:resume",
        "local",
        ...(nodeDeviceId ? ["close"] : []),
        "completed-turn:quiesce",
        "completed-turn:reconcile",
        "completed-turn:resume",
      ]);
      expectUncalled(environments.acquireTurnCredential);
      expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
      const placement = fx.placements.get(fx.SESSION_ID);
      expect([placement?.state, placement?.turnClaim]).toEqual(["active", null]);
      if (retainedNodeAuthority) {
        expect(retainedNodeAuthority).toThrow("placement changed");
      }
    },
  );
});
