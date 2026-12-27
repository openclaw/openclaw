import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { CODEX_APP_SERVER_CONTEXT_ENGINE_HOST } from "../../../context-engine/host-compat.js";
import { readLocalWorkspaceProjection } from "../../../gateway/worker-environments/local-workspace-store.test-support.js";
import { transferSkillResources } from "../../../gateway/worker-environments/skill-resource-transfer.js";
import { createNodeCarrier } from "../../../gateway/worker-environments/skill-resource-transfer.test-support.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../../../infra/agent-events.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../../../logging/logger.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import { skillCommandsToExplicitSelections } from "../../../skills/discovery/chat-command-invocation.js";
import { buildWorkspaceSkillCommandSpecs } from "../../../skills/discovery/command-specs.js";
import { loadSkillRootRecords } from "../../../skills/loading/skill-root-loader.js";
import { loadWorkspaceSkills } from "../../../skills/loading/workspace-skill-loader.js";
import { buildSkillSnapshot } from "../../../skills/loading/workspace-skill-prompt.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { loadSqliteTrajectoryRuntimeEvents } from "../../../trajectory/runtime-store.sqlite.js";
import {
  createOperationalRunInstanceRef,
  InactiveAdmittedRunError,
  prepareAgentRunAdmission,
} from "../../admitted-run-context.js";
import { resolveSessionGitCoauthorPrompt } from "../../git-coauthor-prompt.js";
import { createContextEngine } from "../../harness/context-engine-lifecycle.test-support.js";
import * as harnessHost from "../../harness/host-capability.js";
import { getRegisteredAgentHarness, registerAgentHarness } from "../../harness/registry.js";
import type { AgentHarness, AgentHarnessAttemptParamsV2 } from "../../harness/types.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../../model-auth-markers.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../run-termination.js";
import { registerSandboxBackend, type SandboxBackendFactory } from "../../sandbox/backend.js";
import { createSandboxFsBridge } from "../../sandbox/fs-bridge.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import {
  installSessionPlacementAdmissionProvider,
  prepareSessionPlacementSandbox,
} from "../../session-placement-admission.js";
import { withSessionSkillResources } from "../../session-placement-skill-resources.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import * as workspaceSandbox from "../../workspace-sandbox.js";
import { requireGit } from "../../worktrees/git.js";
import { insertRegistryWorktree } from "../../worktrees/registry.js";
import { initializeManagedWorktreeTestRepository } from "../../worktrees/service.test-support.js";
import type { ManagedWorktreeRecord } from "../../worktrees/types.js";
import { buildPromptImageFailureNotice } from "./images.js";
import { createEmbeddedRunLaneController } from "./lane-controller.js";
import {
  assertDurableTranscriptRevocation,
  assertFreshTranscriptAfterRetirement,
  dispatchCases,
  createDispatchSandboxBackend as backend,
  dispatchFreshTranscriptSuccessor,
} from "./run-attempt-dispatch.cases.test-support.js";
import { prepareAndDispatchEmbeddedRunAttempt } from "./run-attempt-dispatch.js";
import { createSourceTurnDispatchAssertions } from "./run-attempt-dispatch.source-turn.test-support.js";
import { claimAgentSessionWriter } from "./session-bootstrap.js";

vi.mock("../../git-coauthor-prompt.js", () => ({
  resolveSessionGitCoauthorPrompt: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(resolveSessionGitCoauthorPrompt).mockReset();
});

vi.mock("../../runtime-plan/build.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime-plan/build.js")>()),
  buildAgentRuntimePlan: ({
    provider,
    modelId,
    preparedAuthPlan,
  }: {
    provider: string;
    modelId: string;
    preparedAuthPlan: unknown;
  }) => ({
    resolvedRef: { provider, modelId },
    auth: preparedAuthPlan,
    transport: { extraParams: {} },
  }),
}));

afterEach(() => setActivePluginRegistry(createEmptyPluginRegistry()));

async function writeRetrySettings(directory: string, maxRetries: number, maxRetryDelayMs?: number) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "settings.json"),
    JSON.stringify({ retry: { provider: { maxRetries, maxRetryDelayMs } } }),
  );
}

it.each(dispatchCases)(
  "dispatches the generic harness for $agentId/global with policy $sandboxSessionKey, $skillCatalog skills, remote skills $remoteSkills, one-shot $oneShotCliRun, real managed workspace $realManagedWorkspace, explicit cwd $explicitCwd, host media $hostMedia, retired placement $retirePlacement, retired during projection $retireDuringProjection, baseline $diffBaseline, cancelled trajectory $cancelTrajectory, prepared auth $preparedAuth, access $cyberAccessProgram, native access $nativeAccess, preliminary $preliminaryProvider, final $nativeResultProvider, transcript target $transcriptTargetInvalidation/$targetField",
  async ({
    nativeAccess,
    preliminaryProvider,
    nativeResultProvider,
    cyberAccessProgram,
    agentId = "work",
    sandboxSessionKey,
    remoteSkills = false,
    skillCatalog = "none",
    oneShotCliRun,
    managedWorkspace,
    explicitCwd,
    realManagedWorkspace,
    hostMedia,
    retirePlacement,
    retireDuringProjection,
    configuredContextEngine,
    diffBaseline,
    retryCount,
    legacyRetryCount,
    legacyRetryDelayMs,
    retryPreparation,
    cancelTrajectory,
    preparedAuth,
    transcriptTargetInvalidation,
    targetField,
  }) => {
    const attachedSkillTransfer = remoteSkills && hostMedia === "allowed";
    const gitCoauthorPrompt =
      "Git co-authors: add these exact trailers to every commit you make from this session.\n" +
      "Co-authored-by: ada <20+ada@users.noreply.github.com>";
    vi.mocked(resolveSessionGitCoauthorPrompt).mockResolvedValue(gitCoauthorPrompt);
    await withOpenClawTestState({ label: "harness-owner" }, async (state) => {
      const pluginRoot = state.path("claude-bundle");
      const config = {
        agents: {
          ownership: "explicit" as const,
          entries: {
            main:
              sandboxSessionKey === "agent:main:policy" ? { tools: { deny: ["web_search"] } } : {},
            work: { sandbox: { mode: realManagedWorkspace ? ("off" as const) : ("all" as const) } },
          },
          defaults: {
            skipBootstrap: true,
            sandbox: {
              mode: "off" as const,
              backend: realManagedWorkspace ? "docker" : "owner-fixture",
              scope: "agent" as const,
              workspaceAccess:
                diffBaseline || skillCatalog === "sandbox" ? ("rw" as const) : ("none" as const),
              workspaceRoot: state.path("sandbox"),
              prune: { idleHours: 0, maxAgeDays: 0 },
              browser: { enabled: false },
            },
          },
        },
        session: { scope: "global" as const },
        ...(skillCatalog === "sandbox"
          ? {
              plugins: {
                allow: ["sandbox-reviewer"],
                entries: { "sandbox-reviewer": { enabled: true } },
                load: { paths: [pluginRoot] },
              },
            }
          : {}),
      };
      setRuntimeConfigSnapshot(config);
      let workspaceDir = retirePlacement
        ? state.path("workspace-after-retirement")
        : state.workspaceDir;
      let realWorktree: ManagedWorktreeRecord | undefined;
      if (realManagedWorkspace) {
        const repoRoot = await initializeManagedWorktreeTestRepository(state.root);
        const checkout = state.path("managed-checkout");
        await requireGit(repoRoot, [
          "worktree",
          "add",
          "--quiet",
          "-b",
          "openclaw/remote-fixture",
          checkout,
        ]);
        workspaceDir = await fs.realpath(checkout);
        realWorktree = {
          id: randomUUID(),
          name: "remote-fixture",
          repoFingerprint: "remote-fixture",
          repoRoot,
          path: workspaceDir,
          branch: "openclaw/remote-fixture",
          baseRef: "main",
          ownerKind: "session",
          ownerId: "global",
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
        };
        await insertRegistryWorktree(process.env, realWorktree, { provisionedPaths: [] });
        await upsertSessionEntryCore(
          { agentId, sessionKey: "global" },
          {
            sessionId: `${agentId}-global`,
            updatedAt: Date.now(),
            sandbox: "required",
            spawnedCwd: workspaceDir,
            sessionRoot: workspaceDir,
            worktree: {
              id: realWorktree.id,
              branch: realWorktree.branch,
              repoRoot,
              canonicalWorkspaceDir: repoRoot,
            },
          },
        );
      }
      const imagePath = hostMedia
        ? hostMedia === "allowed"
          ? path.join(workspaceDir, "photo.png")
          : state.path("outside.png")
        : undefined;
      if (imagePath) {
        await fs.writeFile(
          imagePath,
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==",
            "base64",
          ),
        );
      }
      const skillDir = path.join(workspaceDir, "skills", "demo");
      const flatAgentFile = path.join(pluginRoot, "agents", "reviewer.md");
      let canonicalFlatAgentFile = flatAgentFile;
      const flatAgentInstructions =
        "---\nname: reviewer\ndescription: Review changes\n---\nReview the submitted changes.\n";
      if (skillCatalog !== "none" || attachedSkillTransfer) {
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "SKILL.md"),
          "---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n",
        );
      }
      if (skillCatalog === "sandbox" || attachedSkillTransfer) {
        await fs.mkdir(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
        if (attachedSkillTransfer) {
          const realAgentsDir = path.join(pluginRoot, "real-agents");
          await fs.mkdir(realAgentsDir);
          await fs.symlink(
            realAgentsDir,
            path.dirname(flatAgentFile),
            process.platform === "win32" ? "junction" : "dir",
          );
          canonicalFlatAgentFile = path.join(await fs.realpath(realAgentsDir), "reviewer.md");
        } else {
          await fs.mkdir(path.dirname(flatAgentFile));
        }
        await fs.writeFile(
          path.join(pluginRoot, ".claude-plugin", "plugin.json"),
          JSON.stringify({ name: "sandbox-reviewer" }),
        );
        await fs.writeFile(flatAgentFile, flatAgentInstructions);
        await fs.writeFile(flatAgentFile + ".bak", "Unselected backup");
        await fs.writeFile(path.join(skillDir, "reference.txt"), "Directory companion");
      }
      const provisioned: string[] = [];
      const setupFile = path.join(workspaceDir, "sandbox-setup.txt");
      const localBackend = vi.fn<SandboxBackendFactory>(async ({ scopeKey }) => {
        provisioned.push(scopeKey);
        if (diffBaseline) {
          await fs.writeFile(setupFile, "setup");
        }
        if (realManagedWorkspace) {
          throw new Error("LOCAL_DOCKER_UNAVAILABLE");
        }
        return backend("owner-fixture", "/workspace", scopeKey);
      });
      const restoreSandbox = registerSandboxBackend(
        realManagedWorkspace ? "docker" : "owner-fixture",
        localBackend,
      );
      const runId = `dispatch-${agentId}`;
      const harnessId = cancelTrajectory || nativeAccess ? "codex" : "owner-fixture";
      const provider = preliminaryProvider ?? (nativeAccess ? "openai" : "fixture");
      let promptSessionId = `${agentId}-global`;
      const cancellation = new AbortController();
      const cancellationError = new Error("session aborted");
      const interrupted =
        transcriptTargetInvalidation === "stopped" || transcriptTargetInvalidation === "restart";
      const interruption =
        transcriptTargetInvalidation === "restart"
          ? createAgentRunRestartAbortError()
          : createAgentRunDirectAbortError("rpc");
      const diagnosticFile = state.path("target-refusal.log");
      const readTargetRefusals = async () => {
        await flushLogger();
        const contents = existsSync(diagnosticFile)
          ? await fs.readFile(diagnosticFile, "utf8")
          : "";
        return contents
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((record) => record["2"] === "session target preparation refused");
      };
      if (transcriptTargetInvalidation) {
        setLoggerOverride({ level: "warn", consoleLevel: "silent", file: diagnosticFile });
      }
      const storePath = state.path("agents", agentId, "sessions", "sessions.json");
      if (cancelTrajectory || transcriptTargetInvalidation === "target" || interrupted) {
        await replaceSessionEntry(
          { sessionKey: "global", storePath },
          { sessionId: `${agentId}-global`, updatedAt: 1 },
        );
      }
      const assertSourceCurrent = vi.fn();
      setActivePluginRegistry(createEmptyPluginRegistry());
      const admission = prepareAgentRunAdmission({
        cfg: config,
        assertSourceCurrent: transcriptTargetInvalidation ? assertSourceCurrent : undefined,
        facts: {
          runId,
          agentId,
          ingress: { kind: "system", boundary: "owner-test", state: "present" },
        },
        operationalRunInstance: createOperationalRunInstanceRef(runId),
      });
      const admittedRunContext = await admission.admit("plugin-harness", "owner-test");
      let retainedRetryPreparer:
        | NonNullable<
            AgentHarnessAttemptParamsV2["hostCapabilities"]
          >["prepareContinuationRetryCount"]
        | undefined;
      const sourceTurn = createSourceTurnDispatchAssertions();
      const successorSourceTurn = createSourceTurnDispatchAssertions("synthetic-successor-source");
      let assertPreparedTarget: (() => void) | undefined;
      let capturedAttempt:
        | Parameters<typeof harnessHost.createAgentHarnessHostCapabilities>[0]["attempt"]
        | undefined;
      let activeControls: ReturnType<typeof laneController.createAttemptControls> | undefined;
      const targetChecked = new Error("prepared transcript target checked");
      let retainedTranscript:
        | Awaited<ReturnType<typeof assertDurableTranscriptRevocation>>
        | undefined;
      let checkRetiredDuringSuccessor: (() => Promise<void>) | undefined;
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (params) => {
        expect(params.cyberAccessProgram).toBe(
          nativeAccess
            ? "daybreak_blue"
            : cyberAccessProgram === undefined
              ? undefined
              : "standard",
        );
        (checkRetiredDuringSuccessor ? successorSourceTurn : sourceTurn).expectBinding(params);
        if (checkRetiredDuringSuccessor) {
          assert(capturedAttempt);
          await assertFreshTranscriptAfterRetirement(
            capturedAttempt,
            workspaceDir,
            checkRetiredDuringSuccessor,
          );
          return makeEmbeddedRunnerAttempt({ sessionIdUsed: params.sessionId });
        }
        if (transcriptTargetInvalidation) {
          if (interrupted) {
            assert(capturedAttempt);
            retainedTranscript = await assertDurableTranscriptRevocation(
              capturedAttempt,
              workspaceDir,
              () => {
                cancellation.abort(interruption);
                if (transcriptTargetInvalidation === "restart") {
                  rotateAgentEventLifecycleGeneration();
                }
              },
              interruption,
              true,
            );
            throw targetChecked;
          }
          if (transcriptTargetInvalidation === "target") {
            assert(capturedAttempt);
            await assertDurableTranscriptRevocation(capturedAttempt, workspaceDir, () => {
              input.sessionPromptState.sessionTarget = {
                ...input.sessionPromptState.sessionTarget!,
                [targetField!]: "synthetic-private-rebound-target",
              };
            });
            throw targetChecked;
          }
          expect(assertPreparedTarget).toBeTypeOf("function");
          assertSourceCurrent.mockClear();
          assertPreparedTarget!();
          expect(assertSourceCurrent).not.toHaveBeenCalled();
          if (transcriptTargetInvalidation === "closed") {
            activeControls!.close();
          } else if (transcriptTargetInvalidation === "replaced") {
            laneController.createAttemptControls({ admittedRunContext });
          } else if (transcriptTargetInvalidation === "identity") {
            promptSessionId = "synthetic-private-rebound-session";
          } else if (transcriptTargetInvalidation === "source-closed") {
            admission.close();
          }
          expect(assertPreparedTarget).toThrow("Session target preparation outlived its attempt");
          throw targetChecked;
        }
        retainedRetryPreparer = params.hostCapabilities?.prepareContinuationRetryCount;
        expect(params).not.toHaveProperty("prepareContinuationRetryCount");
        if (!remoteSkills && retryPreparation !== "omit") {
          const cwd = params.cwd ?? params.workspaceDir;
          retainedRetryPreparer?.({ cwd });
          if (retryPreparation === "mutate") {
            await writeRetrySettings(path.join(cwd, ".openclaw"), 6);
            retainedRetryPreparer?.({ cwd });
          } else if (retryPreparation === "change-cwd") {
            retainedRetryPreparer?.({ cwd: path.join(cwd, "different") });
          }
        }
        return makeEmbeddedRunnerAttempt({
          sessionIdUsed: params.sessionId,
          assistantTexts: [`${params.agentId} answered`],
          replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
          providerRetryMaxRetries: legacyRetryCount,
          providerRetryMaxDelayMs: legacyRetryDelayMs,
          ...(nativeAccess
            ? {
                cyberAccessProgram:
                  nativeResultProvider === "anthropic" ? "standard" : "daybreak_blue",
                runtimeModelSelection: {
                  provider: nativeResultProvider ?? "openai",
                  model: "synthetic-native-final",
                },
              }
            : {}),
        });
      });
      if (cancelTrajectory) {
        runAttempt.mockImplementation(async (attempt) => {
          const host = attempt.hostCapabilities;
          if (!host?.trajectory) {
            throw new Error("Expected the dispatch-owned trajectory recorder");
          }
          host.trajectory.recordEvent("plugin.accepted");
          cancellation.abort(cancellationError);
          admission.close();
          expect(() => host.assertActive()).toThrow();
          expect(() => host.trajectory?.recordEvent("plugin.late")).toThrow();
          await expect(host.trajectory.flush()).rejects.toThrow();
          throw cancellationError;
        });
      }
      const harness: AgentHarness = {
        id: harnessId,
        label: "Owner fixture",
        supports: () => ({ supported: true }),
        conversationToolPolicySupport: "exact",
        contextEngineHostCapabilities: CODEX_APP_SERVER_CONTEXT_ENGINE_HOST.capabilities,
        ...(nativeAccess ? { nativeModelPolicySupport: "exact" as const } : {}),
        runAttempt,
      };
      registerAgentHarness(harness);
      const registeredHarness = getRegisteredAgentHarness(harnessId)?.harness;
      assert(registeredHarness);
      const runtimePluginToolGrant = { pluginId: "owner-tools", toolNames: ["owner_only"] };
      const attachedSkillEntries = attachedSkillTransfer
        ? [
            ...loadWorkspaceSkills(workspaceDir, { workspaceOnly: true }),
            ...loadSkillRootRecords({
              dir: flatAgentFile,
              source: "openclaw-extra",
              markdown: true,
            }),
          ]
        : undefined;
      const attachedSkillCommands = attachedSkillEntries
        ? buildWorkspaceSkillCommandSpecs(workspaceDir, { entries: attachedSkillEntries })
        : [];
      const attachedSkillSelections = attachedSkillEntries
        ? skillCommandsToExplicitSelections(
            ["reviewer", "demo"].map((name) => {
              const command = attachedSkillCommands.find((entry) => entry.skillName === name);
              assert(command);
              return command;
            }),
          )
        : undefined;
      const skillsSnapshot =
        skillCatalog === "none" && !attachedSkillTransfer
          ? undefined
          : await buildSkillSnapshot(workspaceDir, {
              agentId,
              bundledSkillsDir: state.path("missing-bundled-skills"),
              managedSkillsDir: state.path("missing-managed-skills"),
              ...(skillCatalog === "sandbox" ? { config } : {}),
              ...(attachedSkillEntries ? { entries: attachedSkillEntries } : {}),
            });
      if (attachedSkillTransfer) {
        expect(
          skillsSnapshot?.resolvedSkills?.find((skill) => skill.name === "reviewer")?.filePath,
        ).toBe(flatAgentFile);
        expect(attachedSkillSelections?.[0]?.path).toBe(canonicalFlatAgentFile);
        expect(canonicalFlatAgentFile).not.toBe(flatAgentFile);
      }
      const baselineEntered = createDeferred();
      const baseline = createDeferred();
      const params = {
        awaitSessionDiffBaseline: diffBaseline
          ? () => {
              baselineEntered.resolve();
              return baseline.promise;
            }
          : undefined,
        admittedRunContext,
        cyberAccessProgram,
        ...(cancelTrajectory || interrupted ? { abortSignal: cancellation.signal } : {}),
        agentId,
        config,
        runId,
        sessionId: `${agentId}-global`,
        sessionKey: "global",
        sandboxSessionKey,
        workspaceDir,
        ...(explicitCwd
          ? {
              cwd: path.join(workspaceDir, "packages", "app"),
              sessionRoot: workspaceDir,
              permissionMode: "full" as const,
            }
          : {}),
        ...(managedWorkspace
          ? {
              cwd: workspaceDir,
              sessionRoot: workspaceDir,
              permissionMode: "guarded" as const,
            }
          : {}),
        sessionFile: "global",
        prompt:
          skillCatalog === "sandbox" || attachedSkillTransfer
            ? `Use "${flatAgentFile}" and "${path.join(skillDir, "reference.txt")}"; ` +
              (attachedSkillTransfer ? `also "${canonicalFlatAgentFile}". ` : "") +
              `leave "${flatAgentFile}.bak" unchanged. Then read ${flatAgentFile}.`
            : remoteSkills
              ? "Use the skill at /host/skills/demo/SKILL.md."
              : "hello",
        ...(skillsSnapshot ? { skillsSnapshot } : {}),
        ...(remoteSkills
          ? {
              explicitSkillSelections: [
                ...(attachedSkillSelections ?? [
                  { name: "demo", path: "/host/skills/demo/SKILL.md" },
                ]),
                { name: "native", path: "node://worker/skills/native/SKILL.md" },
              ],
            }
          : {}),
        ...(imagePath
          ? {
              media: [{ path: imagePath, contentType: "image/png", kind: "image" as const }],
              requireWorkspaceOnly: true as const,
            }
          : {}),
        timeoutMs: 5_000,
        oneShotCliRun,
        runtimePluginToolGrant,
      };
      sourceTurn.stamp(params);
      const writerClaim =
        transcriptTargetInvalidation === "target" || interrupted
          ? await claimAgentSessionWriter({
              ...params,
              sessionTarget: {
                agentId,
                sessionId: params.sessionId,
                sessionKey: "global",
                storePath,
              },
            })
          : undefined;
      if (writerClaim) {
        expect(writerClaim.expectedWriterRunId).toBe(runId);
      }
      let lifecycleGeneration = getAgentEventLifecycleGeneration();
      const laneController = createEmbeddedRunLaneController({
        getLifecycleGeneration: () => lifecycleGeneration,
        getParams: () => params,
        globalLane: "owner-dispatch-global",
        initialQueuedLifecycleGeneration: lifecycleGeneration,
        setLifecycleGeneration: (value) => {
          lifecycleGeneration = value;
        },
        setParams: () => {},
      });
      if (transcriptTargetInvalidation) {
        const createControls = laneController.createAttemptControls;
        vi.spyOn(laneController, "createAttemptControls").mockImplementation((options) => {
          activeControls = createControls(options);
          return activeControls;
        });
      }
      const authProfileStore = { version: 1, profiles: {} };
      const sourceApiKey =
        preparedAuth === "explicit-header" ? CUSTOM_LOCAL_AUTH_MARKER : "source-api-key";
      const contextEngine = createContextEngine({
        info: {
          id: configuredContextEngine ? "selected-context" : "legacy",
          name: "Fixture context",
        },
      });
      const input = {
        contextEngine,
        runInput: {
          runParams: params,
          provider,
          modelId: "fixture-model",
          workspaceResolution: { agentId, workspaceDir },
          workspaceDir,
          agentDir: state.agentDir(agentId),
          isCanonicalWorkspace: true,
          resolvedSessionKey: "global",
          resolvedToolResultFormat: "markdown",
          startedAtMs: Date.now(),
          startupStages: { mark: vi.fn() },
          emitStartupStageSummary: vi.fn(),
          lifecycleGeneration,
          laneController,
          ...(nativeAccess
            ? {
                preparedModelRuntime: {
                  isCurrent: () => true,
                  modelCatalog: {
                    entries: [],
                    routeVariants: [],
                    nativeProviderOutcomes: {
                      codex: [
                        {
                          provider: "openai",
                          status: "ready",
                          modelAccessPrograms: [
                            {
                              modelId: "fixture-model",
                              runtimeId: "codex",
                              cyber: ["standard"],
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
              }
            : {}),
          progressController: {
            resolveAttemptFastModeParam: () => false,
            maybeAnnounceFastModeAutoOff: vi.fn(),
            notifyExecutionPhase: vi.fn(),
            notifyRunProgress: vi.fn(),
          },
        },
        preparedRuntime: {
          provider,
          modelId: "fixture-model",
          requestedModelId: "fixture-model",
          nativeModelOwned: true,
          ...(nativeAccess
            ? {
                nativeSessionRuntime: {
                  auth: "native",
                  harness: registeredHarness,
                  assertCurrent: async () => {},
                },
              }
            : {}),
          attemptAuthProfileStore: authProfileStore,
          resolveRunAttemptAuthProfileStore: () => authProfileStore,
          snapshot: () => ({
            agentHarness: { id: harnessId },
            pluginHarnessOwnsTransport: true,
            effectiveModel: {
              id: "fixture-model",
              provider,
              api: preparedAuth ? "openai-completions" : "openai-responses",
              input: imagePath ? ["text", "image"] : ["text"],
              ...(preparedAuth
                ? { headers: { Authorization: "Bearer runtime-token", "X-Test": "fixture" } }
                : {}),
            },
            thinkLevel: "off",
            thinking: { kind: "resolved", level: "off" },
            apiKeyInfo: preparedAuth
              ? { apiKey: sourceApiKey, source: "fixture", mode: "api-key" }
              : null,
            runtimeAuthState: preparedAuth
              ? {
                  generation: 1,
                  sourceApiKey,
                  apiKey: preparedAuth === "no-auth" ? CUSTOM_LOCAL_AUTH_MARKER : "runtime-api-key",
                  authMode: "api-key",
                }
              : null,
            activePreparedAuthPlan: {
              providerForAuth: provider,
              authProfileProviderForAuth: provider,
              ...(nativeAccess ? { selectedAuthMode: "native-command" } : {}),
            },
            providerRuntimeHandle: { provider },
          }),
        },
        sessionPromptState: {
          sessionWriterFence: writerClaim
            ? {
                expectedLifecycleRevision: writerClaim.expectedLifecycleRevision,
                expectedWriterRunId: writerClaim.expectedWriterRunId,
              }
            : undefined,
          get sessionId() {
            return promptSessionId;
          },
          sessionFile: "global",
          sessionTarget: {
            agentId,
            sessionId: `${agentId}-global`,
            sessionKey: "global",
            ...(cancelTrajectory || transcriptTargetInvalidation ? { storePath } : {}),
          },
          activePrompt: { persisted: false, internal: false },
          onUserMessagePersisted: vi.fn(),
          settleOwnedTranscriptProjection: vi.fn(async () => {
            if (retireDuringProjection) {
              admission.close();
            }
          }),
          suppressNextUserMessagePersistence: false,
        },
        terminalRetryState: { beforeFinalizeRevisionAttempts: 0 },
        replayState: { replayInvalid: false, hadPotentialSideEffects: false },
        startupStagesEmitted: false,
        bootstrapPromptWarningSignaturesSeen: [],
        resolveRuntimeFallbackReason: () => null,
        observeToolOutcome: vi.fn(),
        isTurnTainted: () => false,
        allocateToolOutcomeOrdinal: () => 1,
      } as unknown as Parameters<typeof prepareAndDispatchEmbeddedRunAttempt>[0];
      const remoteWorkspace = state.path("remote-execution-only");
      const remoteBridgeCommand = vi.fn(async () => {
        throw new Error("Host attachments must not use the remote filesystem bridge");
      });
      let transferredSkills: Awaited<ReturnType<typeof transferSkillResources>>;
      if (attachedSkillTransfer) {
        const carrierRoot = state.path("attached-skill-carrier");
        await fs.mkdir(carrierRoot, { recursive: true });
        const carrier = await createNodeCarrier(carrierRoot);
        transferredSkills = await transferSkillResources({
          snapshot: skillsSnapshot,
          explicitSelections: params.explicitSkillSelections,
          tunnel: carrier,
          remoteWorkspaceDir: carrier.workspace,
          assertCurrent: () => {},
        });
        assert(transferredSkills);
      }
      const remoteSandbox = remoteSkills
        ? createSandboxTestContext({
            overrides: {
              workspaceDir: imagePath ? remoteWorkspace : workspaceDir,
              agentWorkspaceDir: imagePath ? remoteWorkspace : workspaceDir,
              containerWorkdir: "/native/guest",
              readOnlyResourceMounts: transferredSkills?.mounts ?? [
                { hostPath: "/host/skills/demo", containerPath: "/remote/inbound/0" },
              ],
            },
          })
        : null;
      if (imagePath && remoteSandbox) {
        remoteSandbox.backend = {
          ...backend("remote-fixture", "/native/guest"),
          runShellCommand: remoteBridgeCommand,
        };
        remoteSandbox.fsBridge = createSandboxFsBridge({
          sandbox: { ...remoteSandbox, backend: remoteSandbox.backend },
        });
      }
      const remoteImageRead = remoteSandbox?.fsBridge
        ? vi.spyOn(remoteSandbox.fsBridge, "readFile")
        : undefined;
      let sourceExistedAtRetirement: boolean | undefined;
      const resolvePlacementSandbox = vi.fn(async () => {
        if (retirePlacement) {
          sourceExistedAtRetirement = existsSync(workspaceDir);
          admission.close();
        }
        return { sandbox: remoteSandbox, assertCurrent() {}, [Symbol.dispose]() {} };
      });
      const sandboxProvider = { prepareSandbox: resolvePlacementSandbox };
      const restorePlacement = installSessionPlacementAdmissionProvider({
        assertCompactionSuccessorAllowed() {},
        executeLocalTurn: async (_claim, runLocal) => runLocal(),
        executeTurn: async (_claim, _params, runLocal) => runLocal(),
        ...sandboxProvider,
      });
      const projection = state.path("managed-projection");
      const projectedSandbox = createSandboxTestContext({
        overrides: {
          workspaceSource: "managed-worktree",
          required: true,
          workspaceAccess: "rw",
          workspaceDir: projection,
          agentWorkspaceDir: projection,
        },
      });
      const preparation =
        managedWorkspace && !realManagedWorkspace
          ? vi
              .spyOn(workspaceSandbox, "preparePluginHarnessWorkspace")
              .mockImplementation(async (request) => ({
                ...(await prepareSessionPlacementSandbox(request)),
                workspace: {
                  [Symbol.dispose]: () => projectedSandbox[Symbol.dispose]?.(),
                  effectiveCwd: projection,
                  effectiveWorkspace: projection,
                  resolvedWorkspace: workspaceDir,
                  effectiveFsWorkspaceOnly: true,
                  sessionPermissionRoot: projection,
                  sessionPermissionPolicy: { root: projection, mode: "guarded" },
                  sandbox: projectedSandbox,
                  sandboxReport: { mode: "all", sandboxed: true },
                  sandboxSessionKey: "global",
                  sessionAgentId: agentId,
                },
              }))
          : undefined;
      if (retryCount !== undefined) {
        const settingsDir = explicitCwd
          ? path.join(workspaceDir, "packages", "app", ".openclaw")
          : managedWorkspace && !realManagedWorkspace
            ? path.join(projection, ".openclaw")
            : state.agentDir(agentId);
        await writeRetrySettings(settingsDir, retryCount, 5);
        if (explicitCwd || (managedWorkspace && !realManagedWorkspace)) {
          await writeRetrySettings(path.join(workspaceDir, ".openclaw"), 7);
        }
      }
      const createHost = harnessHost.createAgentHarnessHostCapabilities;
      const hostObserver = transcriptTargetInvalidation
        ? vi
            .spyOn(harnessHost, "createAgentHarnessHostCapabilities")
            .mockImplementation((...args) => {
              capturedAttempt = args[0].attempt;
              assertPreparedTarget = args[0].attempt.preparedSessionTarget?.assertCurrent;
              return createHost(...args);
            })
        : undefined;
      const pending = transferredSkills
        ? withSessionSkillResources(transferredSkills, () =>
            prepareAndDispatchEmbeddedRunAttempt(input),
          )
        : prepareAndDispatchEmbeddedRunAttempt(input);
      void pending.catch(() => {});
      const expectNoDispatch = () => {
        for (const operation of [resolvePlacementSandbox, localBackend, runAttempt]) {
          expect(operation).not.toHaveBeenCalled();
        }
      };
      try {
        if (retireDuringProjection) {
          await expect(pending).rejects.toThrow(
            "embedded attempt reached dispatch without an active admitted run",
          );
          await expect(pending).rejects.toBeInstanceOf(InactiveAdmittedRunError);
          expectNoDispatch();
          return;
        }
        if (transcriptTargetInvalidation) {
          await expect(pending).rejects.toBe(targetChecked);
          if (interrupted) {
            expect(await readTargetRefusals()).toEqual([]);

            const retiredTarget = assertPreparedTarget!;
            checkRetiredDuringSuccessor = async () => {
              expect(retiredTarget).toThrow("Session target preparation outlived its attempt");
              await retainedTranscript!.assertRejectedWrite();
              expect(retiredTarget).toThrow("Session target preparation outlived its attempt");
            };
            try {
              await dispatchFreshTranscriptSuccessor(input, successorSourceTurn);
            } finally {
              assertPreparedTarget = retiredTarget;
              checkRetiredDuringSuccessor = undefined;
            }
          }
          expect(runAttempt).toHaveBeenCalledTimes(interrupted ? 2 : 1);
          expect(assertPreparedTarget).toThrow("Session target preparation outlived its attempt");
          expect(assertPreparedTarget).toThrow("Session target preparation outlived its attempt");
          const refusals = await readTargetRefusals();
          expect(refusals.map((record) => record["1"])).toEqual([
            {
              runId,
              reason:
                transcriptTargetInvalidation === "target"
                  ? "target_changed"
                  : transcriptTargetInvalidation === "identity"
                    ? "session_identity_changed"
                    : transcriptTargetInvalidation === "source-closed"
                      ? "scope_authority_refused"
                      : "attempt_inactive",
              ...(targetField ? { field: targetField } : {}),
            },
          ]);
          expect(JSON.stringify(refusals)).not.toContain("synthetic-private");
          expect(JSON.stringify(refusals)).not.toContain("synthetic private");
          return;
        }
        if (retryPreparation === "change-cwd") {
          await expect(pending).rejects.toThrow(
            "Native execution cwd changed after continuation retry preparation",
          );
          expect(() => retainedRetryPreparer?.({ cwd: workspaceDir })).toThrow();
          return;
        }
        if (cancelTrajectory) {
          await expect(pending).rejects.toBe(cancellationError);
          expect(runAttempt).toHaveBeenCalledOnce();
          expect(
            await loadSqliteTrajectoryRuntimeEvents({
              sessionId: `${agentId}-global`,
              storePath,
            }),
          ).toEqual([expect.objectContaining({ type: "plugin.accepted", source: "runtime" })]);
          return;
        }
        if (diffBaseline) {
          await awaitGateBeforeSettlement(
            baselineEntered.promise,
            pending,
            "Sandbox setup bypassed workspace attribution",
          );
          expectNoDispatch();
          expect(existsSync(setupFile)).toBe(false);
          if (diffBaseline === "failed") {
            const failure = new Error("workspace attribution failed");
            baseline.reject(failure);
            await expect(pending).rejects.toBe(failure);
          } else {
            if (diffBaseline === "revoked") {
              admission.close();
            }
            baseline.resolve();
            if (diffBaseline === "revoked") {
              await expect(pending).rejects.toThrow();
            }
          }
          if (diffBaseline !== "settled") {
            expectNoDispatch();
            return;
          }
          await pending;
          expect(await fs.readFile(setupFile, "utf8")).toBe("setup");
        }
        if (retirePlacement) {
          await expect(pending).rejects.toThrow(
            "Sandbox preparation requires an active admitted run",
          );
          expect(resolvePlacementSandbox).toHaveBeenCalledOnce();
          expect(localBackend).not.toHaveBeenCalled();
          expect(runAttempt).not.toHaveBeenCalled();
          expect(existsSync(workspaceDir)).toBe(sourceExistedAtRetirement);
          return;
        }
        if (realManagedWorkspace && realWorktree) {
          const outcome = await pending.then(
            (result) => ({ result, error: undefined }),
            (error: unknown) => ({ result: undefined, error }),
          );
          const projectionRecord = await readLocalWorkspaceProjection(realWorktree.id);
          if (!remoteSkills) {
            expect(outcome.error).toMatchObject({
              code: "sandbox_provisioning",
              backendId: "docker",
              message: "LOCAL_DOCKER_UNAVAILABLE",
            });
            expect(localBackend).toHaveBeenCalledOnce();
            expect(localBackend.mock.calls[0]?.[0].workspaceSource).toBe("managed-worktree");
            expect(projectionRecord).toBeDefined();
            expect(runAttempt).not.toHaveBeenCalled();
            return;
          }
          expect(localBackend).not.toHaveBeenCalled();
          expect(projectionRecord).toBeUndefined();
          expect(resolvePlacementSandbox).toHaveBeenCalledOnce();
          expect(remoteBridgeCommand).not.toHaveBeenCalled();
          if (remoteImageRead) {
            expect(remoteImageRead).not.toHaveBeenCalled();
          }
          await expect(fs.stat(remoteWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
          expect(outcome.error).toBeUndefined();
          expect(outcome.result?.dispatchedAttempt.rawAttempt.terminal).toEqual({ kind: "ok" });
          expect(runAttempt).toHaveBeenCalledOnce();
          const dispatched = runAttempt.mock.calls[0]?.[0];
          expect(dispatched).toMatchObject({
            workspaceDir,
            cwd: workspaceDir,
            sessionRoot: workspaceDir,
            sandbox: remoteSandbox,
          });
          if (attachedSkillTransfer) {
            assert(dispatched);
            const [flatReference, directoryReference, canonicalReference, backupReference] = [
              ...dispatched.prompt.matchAll(/"([^"]+)"/gu),
            ].map((match) => match[1]);
            assert(flatReference);
            assert(directoryReference);
            assert(canonicalReference);
            expect(canonicalReference).toBe(flatReference);
            expect(await fs.readFile(flatReference, "utf8")).toBe(flatAgentInstructions);
            expect(await fs.readFile(canonicalReference, "utf8")).toBe(flatAgentInstructions);
            expect(await fs.readFile(directoryReference, "utf8")).toBe("Directory companion");
            expect(backupReference).toBe(flatAgentFile + ".bak");
            expect(dispatched.prompt.endsWith(`Then read ${flatReference}.`)).toBe(true);
            expect(dispatched.explicitSkillSelections).toEqual([
              { name: "reviewer", path: flatReference },
              { name: "demo", path: path.join(path.dirname(directoryReference), "SKILL.md") },
              { name: "native", path: "node://worker/skills/native/SKILL.md" },
            ]);
            expect(path.basename(flatReference)).toBe("SKILL.md");
            expect(await fs.readdir(path.dirname(flatReference))).toEqual(["SKILL.md"]);
            expect(params.explicitSkillSelections?.[0]?.path).toBe(canonicalFlatAgentFile);
          } else {
            expect(dispatched?.prompt).toBe(
              hostMedia === "outside"
                ? `Use the skill at /remote/inbound/0/SKILL.md.\n\n${buildPromptImageFailureNotice(1)}`
                : "Use the skill at /remote/inbound/0/SKILL.md.",
            );
            expect(dispatched?.explicitSkillSelections).toEqual([
              { name: "demo", path: "/remote/inbound/0/SKILL.md" },
              { name: "native", path: "node://worker/skills/native/SKILL.md" },
            ]);
            expect(params.explicitSkillSelections?.[0]?.path).toBe("/host/skills/demo/SKILL.md");
          }
          if (hostMedia === "allowed") {
            expect(dispatched?.images).toMatchObject([{ mimeType: "image/png" }]);
          }
          return;
        }
        const { dispatchedAttempt: result } = await pending;
        sourceTurn.expectPrepared(result.preparedAttempt);
        const dispatched = runAttempt.mock.calls[0]?.[0];
        expect(result.rawAttempt.terminal).toEqual({ kind: "ok" });
        if (cyberAccessProgram === "daybreak_blue" && !nativeAccess) {
          expect(result.rawAttempt.cyberAccessProgramFallback).toEqual({
            previous: "daybreak_blue",
            program: "standard",
          });
          expect(result.rawAttempt.cyberAccessProgramRepair).toBeUndefined();
        }
        if (nativeAccess) {
          expect(result.rawAttempt.cyberAccessProgramRepair).toBeUndefined();
          expect(result.rawAttempt.runtimeModelSelection).toEqual({
            provider: nativeResultProvider ?? "openai",
            model: "synthetic-native-final",
          });
        }
        expect(result.rawAttempt.assistantTexts).toEqual([`${agentId} answered`]);
        expect(result.rawAttempt.providerRetryMaxRetries).toBe(
          retryPreparation === "omit" ? legacyRetryCount : (retryCount ?? legacyRetryCount),
        );
        expect(result.rawAttempt.providerRetryMaxDelayMs).toBe(legacyRetryDelayMs);
        expect(() => retainedRetryPreparer?.({ cwd: workspaceDir })).toThrow();
        if (explicitCwd) {
          expect(dispatched).toMatchObject({
            workspaceDir,
            cwd: path.join(workspaceDir, "packages", "app"),
            sessionRoot: workspaceDir,
            permissionMode: "full",
          });
        }
        expect(runAttempt).toHaveBeenCalledOnce();
        expect(dispatched).toMatchObject({
          agentId,
          sessionKey: "global",
          sandboxSessionKey,
          gitCoauthorPrompt,
        });
        expect(dispatched?.contextEngine).toBe(configuredContextEngine ? contextEngine : undefined);
        expect(resolveSessionGitCoauthorPrompt).toHaveBeenCalledExactlyOnceWith({
          config,
          agentId,
          sessionKey: "global",
          sessionId: `${agentId}-global`,
          storePath: undefined,
        });
        expect.soft(dispatched?.oneShotCliRun).toBe(oneShotCliRun);
        if (sandboxSessionKey === "agent:main:policy") {
          expect(dispatched?.preparedWebSearchPolicy).toMatchObject({
            allowed: false,
            persistentAllowed: false,
          });
        }
        if (preparedAuth) {
          expect(dispatched?.model.headers).toEqual({
            Authorization: preparedAuth === "explicit-header" ? "Bearer runtime-token" : null,
            "X-Test": "fixture",
          });
        }
        const sandbox = dispatched?.sandbox;
        if (managedWorkspace && !remoteSkills) {
          expect(preparation).toHaveBeenCalledWith(expect.objectContaining({ admittedRunContext }));
          expect(dispatched).toMatchObject({
            workspaceDir: projection,
            cwd: projection,
            sessionRoot: projection,
            permissionMode: "guarded",
            sandbox: projectedSandbox,
          });
          expect(params.workspaceDir).toBe(workspaceDir);
        } else if (skillCatalog === "sandbox") {
          const sandboxSkillPath = "/workspace/.openclaw/sandbox-skills/skills/demo/SKILL.md";
          expect(dispatched?.skillsSnapshot?.prompt).toContain(
            `<location>${sandboxSkillPath}</location>`,
          );
          expect(dispatched?.skillsSnapshot?.prompt).not.toContain(path.join(skillDir, "SKILL.md"));
          expect(params.skillsSnapshot?.prompt).toBe(skillsSnapshot?.prompt);
          expect(sandbox?.workspaceAccess).toBe("rw");
          assert(dispatched);
          assert(sandbox?.skillsWorkspaceDir);
          const sandboxSkillsRoot = "/workspace/.openclaw/sandbox-skills";
          expect(dispatched.prompt).toBe(
            `Use "${sandboxSkillsRoot}/skills/agents/SKILL.md" and "${sandboxSkillsRoot}/skills/demo/reference.txt"; leave "${flatAgentFile}.bak" unchanged. Then read ${sandboxSkillsRoot}/skills/agents/SKILL.md.`,
          );
          const [flatReference, directoryReference] = [
            ...dispatched.prompt.matchAll(/"([^"]+)"/gu),
          ].map((match) => match[1]);
          assert(flatReference);
          assert(directoryReference);
          for (const [reference, content] of [
            [flatReference, flatAgentInstructions],
            [directoryReference, "Directory companion"],
          ] as const) {
            const stagedPath = path.join(
              sandbox.skillsWorkspaceDir,
              path.posix.relative(sandboxSkillsRoot, reference),
            );
            expect(await fs.readFile(stagedPath, "utf8")).toBe(content);
          }
        } else if (skillCatalog === "host") {
          expect(dispatched?.skillsSnapshot?.prompt).toBe(skillsSnapshot?.prompt);
          expect(sandbox).toBeNull();
        } else if (agentId === "work" && sandboxSessionKey === "global") {
          expect(provisioned).toHaveLength(1);
          expect(provisioned[0]).toMatch(/^agent:work:workspace:/);
          expect(sandbox?.runtimeId).toBe(provisioned[0]);
          if (diffBaseline) {
            expect(sandbox?.workspaceDir).toBe(workspaceDir);
          } else {
            expect(sandbox?.workspaceDir.startsWith(state.path("sandbox"))).toBe(true);
          }
        } else {
          expect(provisioned).toEqual([]);
          expect(sandbox).toBeNull();
        }
      } finally {
        baseline.resolve();
        await pending.catch(() => undefined);
        await retainedTranscript?.dispose();
        try {
          if (transferredSkills) {
            await transferredSkills.cleanup();
            await expect(
              fs.stat(path.dirname(transferredSkills.mounts[0]!.containerPath)),
            ).rejects.toMatchObject({ code: "ENOENT" });
          }
        } finally {
          await flushLogger();
          setLoggerOverride(null);
          resetLogger();
          hostObserver?.mockRestore();
          preparation?.mockRestore();
          remoteImageRead?.mockRestore();
          restorePlacement();
          admission.close();
          restoreSandbox();
        }
      }
    });
  },
);
