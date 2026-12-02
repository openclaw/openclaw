import { isDeepStrictEqual } from "node:util";
import { listAgentIds, resolveAgentDir } from "../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { raceWithAbortSignal } from "../agents/agent-tools.abort.js";
import { resolveCliRuntimeCanonicalProvider } from "../agents/cli-backends.js";
import { getRegisteredAgentHarness } from "../agents/harness/registry.js";
import { requiresAgentHarnessPluginSelection } from "../agents/harness/runtime-plugin-load-plan.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { requestNativeRuntimeConsent } from "../agents/harness/setup-consent.js";
import { hasRememberedNativeRuntimeConsent } from "../config/native-runtime-consent.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginCache } from "../plugins/plugin-cache.js";
import { withPluginCache } from "../plugins/plugin-cache.js";
import { withPluginLifecycleLeaseAsync } from "../plugins/plugin-lifecycle-lease.js";
import { resolvePluginMetadataSnapshotAsync } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";
import {
  type StageContext,
  type StagedCandidate,
  parseInferenceRef,
  throwIfSetupInferenceCancelled,
  SETUP_INFERENCE_TEST_TIMEOUT_MS,
  SetupInferenceOwnerDriftError,
} from "./setup-inference-core.js";
import type { SetupCredentialActivationReceipt } from "./setup-inference-credential-access.js";
import type { SetupNativeEnrollment } from "./setup-inference-enrollment.js";
import { loadSetupInferencePluginGeneration } from "./setup-inference-turn.js";
import type { SetupInferencePluginGeneration } from "./setup-inference-turn.js";
import {
  captureSystemAgentOwnerPluginArtifacts,
  type SystemAgentOwnerPluginArtifactSnapshot,
} from "./verified-inference.js";

export type SetupHarnessVerification = {
  ok: true;
  latencyMs: number;
  binding: {
    artifacts: SystemAgentOwnerPluginArtifactSnapshot;
    agentId: string;
    agentDir: string;
    enrollmentGeneration: string | undefined;
    verification?: "inference";
    starterPermissionMode?: "guarded";
  };
  activation?: SetupCredentialActivationReceipt;
};

/** Use the prepared runtime's declaration before verification or activation can run it. */
export async function prepareSetupNativeRuntimeConsent(
  ctx: StageContext,
  staged: StagedCandidate,
  cache: PluginCache,
): Promise<{ config: OpenClawConfig; generation?: SetupInferencePluginGeneration }> {
  const { config, agentRuntimeId: runtime } = staged;
  if (
    !ctx.params.prompter ||
    !runtime ||
    runtime === "openclaw" ||
    runtime === "auto" ||
    hasRememberedNativeRuntimeConsent(config, ctx.routeAgentId, runtime) ||
    resolveCliRuntimeCanonicalProvider({ runtime, config, includeSetupRegistry: true })
  ) {
    return { config };
  }
  throwIfSetupInferenceCancelled(ctx.params);
  const ref = parseInferenceRef(staged.modelRef);
  const generation = await loadSetupInferencePluginGeneration({
    cache,
    config,
    workspaceDir: ctx.workspace,
    selection: {
      provider: ref.provider,
      modelId: ref.model,
      runtime,
      agentId: ctx.routeAgentId,
    },
    pendingPluginInstalls: staged.pendingPluginInstalls,
  });
  throwIfSetupInferenceCancelled(ctx.params);
  const consented = await withPluginRuntimeGenerationScope(generation, async () => {
    const harness = getRegisteredAgentHarness(runtime)?.harness;
    if (!harness) {
      throw new Error(`The ${runtime} runtime is not available for setup.`);
    }
    return requestNativeRuntimeConsent({
      config,
      agentId: ctx.routeAgentId,
      harness,
      prompter: ctx.params.prompter,
      assertCurrent: () => {
        throwIfSetupInferenceCancelled(ctx.params);
        if (getRegisteredAgentHarness(runtime)?.harness !== harness) {
          throw new SetupInferenceOwnerDriftError("The runtime changed during permission setup.");
        }
      },
    });
  });
  return { config: consented, generation };
}

/** Retain the consent generation while projecting the verified candidate's metadata. */
export async function prepareSetupVerificationGeneration(
  ctx: StageContext,
  staged: StagedCandidate,
  candidate: OpenClawConfig,
  cache: PluginCache,
  preparedGeneration?: SetupInferencePluginGeneration,
): Promise<{ generation?: SetupInferencePluginGeneration; metadata: PluginMetadataSnapshot }> {
  const { params, routeAgentId } = ctx;
  const ref = parseInferenceRef(staged.modelRef);
  const selection = { provider: ref.provider, modelId: ref.model, agentId: routeAgentId };
  const implicitHarness =
    !staged.agentRuntimeId && requiresAgentHarnessPluginSelection(selection, candidate);
  const generation = preparedGeneration
    ? {
        ...preparedGeneration,
        config: candidate,
        metadataSnapshot: await withPluginCache(cache, () =>
          resolvePluginMetadataSnapshotAsync({
            config: candidate,
            workspaceDir: ctx.workspace,
            env: process.env,
            index: preparedGeneration.metadataSnapshot.index,
            allowCurrent: false,
          }),
        ),
      }
    : implicitHarness ||
        (staged.pendingPluginInstalls && Object.keys(staged.pendingPluginInstalls).length > 0)
      ? await withPluginLifecycleLeaseAsync({ signal: params.signal }, async () =>
          loadSetupInferencePluginGeneration({
            cache,
            config: candidate,
            workspaceDir: ctx.workspace,
            selection: {
              ...selection,
              runtime: staged.agentRuntimeId ?? (implicitHarness ? undefined : "openclaw"),
            },
            pendingPluginInstalls: staged.pendingPluginInstalls,
          }),
        )
      : undefined;
  const metadata =
    generation?.metadataSnapshot ??
    (await resolvePluginMetadataSnapshotAsync({
      config: candidate,
      workspaceDir: ctx.workspace,
      env: process.env,
    }));
  return { generation, metadata };
}

export async function verifySetupHarness(params: {
  route: SystemAgentConfiguredRoute;
  cache: PluginCache;
  generation?: SetupInferencePluginGeneration;
  signal?: AbortSignal;
  assertCurrent: () => void;
  enrollment?: SetupNativeEnrollment;
  activateAfterVerifying?: SetupHarnessVerification["binding"];
}): Promise<SetupHarnessVerification | undefined> {
  const { route } = params;
  const runtime = route.runner === "embedded" ? route.agentHarnessRuntimeOverride : undefined;
  if (route.authProfileId || !runtime || runtime === "openclaw" || runtime === "auto") {
    return undefined;
  }
  params.assertCurrent();
  const agentId = route.agentId;
  if (!listAgentIds(route.runConfig).includes(agentId)) {
    throw new SetupInferenceOwnerDriftError("The configured agent for this connection changed.");
  }
  const agentDir = resolveAgentDir(route.runConfig, agentId);
  const enrollment = params.enrollment;
  if (
    enrollment &&
    (enrollment.runtimeId !== runtime ||
      enrollment.agentId !== agentId ||
      enrollment.agentDir !== agentDir)
  ) {
    throw new SetupInferenceOwnerDriftError(
      "The pending enrollment belongs to a different agent or runtime.",
    );
  }
  const workspaceDir = resolveAgentWorkspaceDir(route.runConfig, route.agentId, process.env);
  const generation =
    params.generation ??
    (await loadSetupInferencePluginGeneration({
      cache: params.cache,
      config: route.runConfig,
      workspaceDir,
      selection: {
        provider: route.provider,
        modelId: route.model,
        runtime,
        agentId: route.agentId,
      },
    }));
  params.assertCurrent();
  return await withPluginRuntimeGenerationScope(generation, async () => {
    const registration = getRegisteredAgentHarness(runtime);
    const harness = registration?.harness;
    if (!harness?.verifySetup || harness.authBootstrap !== "harness") {
      return undefined;
    }
    const selection = resolveAgentHarnessSelectionDecision({
      provider: route.provider,
      modelId: route.model,
      config: route.runConfig,
      agentId: route.agentId,
      agentHarnessRuntimeOverride: runtime,
    });
    if (selection.builtIn || selection.harness !== harness) {
      return undefined;
    }
    const verify = harness.verifySetup.bind(harness);
    const ownerPluginId = registration?.ownerPluginId;
    if (!ownerPluginId) {
      throw new Error("The setup verification harness has no plugin owner.");
    }
    if (enrollment && (ownerPluginId !== enrollment.pluginId || !harness.activateSetupEnrollment)) {
      throw new SetupInferenceOwnerDriftError(
        "The runtime does not own this pending native enrollment.",
      );
    }
    const capture = () =>
      captureSystemAgentOwnerPluginArtifacts({
        config: route.runConfig,
        executionRoute: route,
      });
    const artifacts = capture();
    if (!artifacts.ownerPluginArtifacts.some((entry) => entry.pluginId === ownerPluginId)) {
      throw new Error("The setup verification harness has no trusted runtime artifact.");
    }
    const timeout = AbortSignal.timeout(SETUP_INFERENCE_TEST_TIMEOUT_MS);
    const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
    let open = true;
    const assertCurrent = () => {
      if (!open) {
        throw new Error("The setup verification operation has closed.");
      }
      signal.throwIfAborted();
      params.assertCurrent();
      if (getRegisteredAgentHarness(runtime)?.harness !== harness) {
        throw new SetupInferenceOwnerDriftError("The setup verification harness changed.");
      }
    };
    const started = Date.now();
    let enrollmentGeneration: string | undefined;
    let verification: "inference" | undefined;
    let starterPermissionMode: "guarded" | undefined;
    const context = {
      config: route.runConfig,
      agentId,
      agentDir,
      provider: route.provider,
      modelId: route.model,
      workspaceDir,
      signal,
      assertCurrent,
    };
    try {
      assertCurrent();
      await raceWithAbortSignal(
        verify({
          ...context,
          ...(enrollment ? { pendingEnrollmentGeneration: enrollment.generation } : {}),
          bindEnrollmentGeneration: (enrollmentId, evidence) => {
            assertCurrent();
            if (
              enrollmentGeneration !== undefined ||
              (evidence !== undefined &&
                (!enrollment ||
                  evidence.verification !== "inference" ||
                  (evidence.starterPermissionMode !== undefined &&
                    (evidence.starterPermissionMode !== "guarded" ||
                      harness.hostToolAuthority !== "exclusive")))) ||
              !/^[a-zA-Z0-9_-]{1,128}$/u.test(enrollmentId)
            ) {
              throw new Error(
                "The native setup verification did not bind one valid enrollment generation.",
              );
            }
            enrollmentGeneration = enrollmentId;
            verification = evidence?.verification;
            starterPermissionMode = evidence?.starterPermissionMode;
          },
        }),
        signal,
      );
      assertCurrent();
      if (!isDeepStrictEqual(artifacts, capture())) {
        throw new SetupInferenceOwnerDriftError(
          "The setup verification plugin changed during its check.",
        );
      }
      if (enrollment && enrollmentGeneration !== enrollment.generation) {
        throw new SetupInferenceOwnerDriftError(
          "The runtime did not verify the pending native enrollment.",
        );
      }
      const binding = {
        artifacts,
        agentId,
        agentDir,
        enrollmentGeneration,
        ...(verification ? { verification } : {}),
        ...(starterPermissionMode ? { starterPermissionMode } : {}),
      };
      let activation: SetupCredentialActivationReceipt | undefined;
      if (params.activateAfterVerifying) {
        if (
          !enrollment ||
          !harness.activateSetupEnrollment ||
          !isDeepStrictEqual(binding, params.activateAfterVerifying)
        ) {
          throw new SetupInferenceOwnerDriftError("The native sign-in changed before activation.");
        }
        // Await the write receipt even if cancellation arrives during the write so the transaction can roll it back.
        // Never discard a generation after an uncertain write; only a successful rollback
        // or refusal before this boundary proves that it is not the active account.
        enrollment.mayBeCommitted = true;
        const receipt = await harness.activateSetupEnrollment({
          ...context,
          enrollmentGeneration: enrollment.generation,
        });
        activation = {
          assertCurrent: receipt.assertCurrent,
          rollback: async () => {
            await receipt.rollback();
            enrollment.mayBeCommitted = false;
          },
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - started,
        binding,
        activation,
      } satisfies SetupHarnessVerification;
    } finally {
      open = false;
    }
  });
}
