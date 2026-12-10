import { readConfigFileSnapshot } from "../config/config.js";
import type { ConfigFileSnapshot } from "../config/types.openclaw.js";
import { createPluginCache } from "../plugins/plugin-cache.js";
import { runProviderPluginAuthMethodUnpersisted } from "../plugins/provider-auth-method.js";
import type { ProviderNativeEnrollmentStage } from "../plugins/provider-authentication.types.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";
import {
  SetupInferenceOwnerDriftError,
  throwIfSetupInferenceCancelled,
  waitForProviderAuth,
  type ActivateSetupInferenceParams,
  type SetupNativeEnrollment,
  type SetupNativeEnrollmentLifecycle,
  type StageContext,
} from "./setup-inference-core.js";
import { verifySetupHarness, type SetupHarnessVerification } from "./setup-inference-harness.js";

export async function runGuidedSetupProviderAuth(
  params: Parameters<typeof runProviderPluginAuthMethodUnpersisted>[0],
  native?: {
    owner: Pick<SetupNativeEnrollment, "pluginId" | "agentId" | "agentDir">;
    lifecycle: SetupNativeEnrollmentLifecycle;
    allowStage: boolean;
  },
) {
  let open = true;
  try {
    const result = await waitForProviderAuth(
      runProviderPluginAuthMethodUnpersisted({
        ...params,
        ...(native?.allowStage
          ? {
              stageNativeEnrollment: (stage) => {
                if (!open) {
                  throw new Error("This native sign-in operation has closed.");
                }
                native.lifecycle.adopt(native.owner, stage);
              },
            }
          : {}),
      }),
      params.signal,
    );
    const stage = native?.lifecycle.stage;
    if (stage && (result.profiles.length || result.agentRuntimeId !== stage.runtimeId)) {
      throw new Error("The native sign-in did not return a matching profileless runtime.");
    }
    return result;
  } finally {
    open = false;
  }
}

export async function promoteSetupNativeEnrollment(params: {
  ctx: StageContext;
  enrollment: SetupNativeEnrollment;
  binding: SetupHarnessVerification["binding"];
  assertCurrent: () => void;
  writeConfig: boolean;
  resolveCurrent: (
    latest: ConfigFileSnapshot,
  ) => Promise<SystemAgentConfiguredRoute | null | undefined>;
}) {
  const { ctx, assertCurrent, enrollment, binding, writeConfig } = params;
  if (!writeConfig) {
    await ctx.beforePersistentEffect();
  }
  const latest = await readConfigFileSnapshot();
  const current = await params.resolveCurrent(latest);
  if (!current) {
    throw new SetupInferenceOwnerDriftError(
      "No current connection route matches this native enrollment. Restart setup to select the account again.",
    );
  }
  if (!writeConfig) {
    ctx.params.onCommitStarted?.(latest.sourceConfig);
  }
  // The receipt can run after config reload. Dispose this operation owner only after settlement.
  const cache = (enrollment.activationCache ??= createPluginCache());
  const promoted = await verifySetupHarness({
    route: current,
    cache,
    enrollment,
    activateAfterVerifying: binding,
    signal: ctx.params.signal,
    assertCurrent: () => {
      assertCurrent();
      enrollment.assertOriginCurrent();
    },
  });
  if (!promoted?.activation) {
    throw new SetupInferenceOwnerDriftError(
      "The native runtime did not activate the verified sign-in.",
    );
  }
  return promoted.activation;
}

export function createSetupNativeEnrollment(
  params: ActivateSetupInferenceParams,
): SetupNativeEnrollmentLifecycle {
  let stage: SetupNativeEnrollment | undefined;
  let deferred = false;
  const release = async () => {
    const owned = stage;
    stage = undefined;
    // This only discards a pending generation. The native activation receipt owns rollback.
    try {
      await owned?.release(owned.mayBeCommitted ? "retain" : "discard");
    } finally {
      await owned?.activationCache?.[Symbol.asyncDispose]();
    }
  };
  return {
    get stage() {
      return stage;
    },
    adopt(
      owner: Pick<SetupNativeEnrollment, "pluginId" | "agentId" | "agentDir">,
      value: ProviderNativeEnrollmentStage,
    ) {
      throwIfSetupInferenceCancelled(params);
      const enrollmentId = value.generation;
      if (stage || !/^[a-zA-Z0-9_-]{1,128}$/u.test(enrollmentId)) {
        throw new Error("Setup expected one valid pending native enrollment.");
      }
      stage = {
        ...owner,
        runtimeId: value.runtimeId,
        generation: enrollmentId,
        release: value.release,
        mayBeCommitted: false,
        assertOriginCurrent: () => throwIfSetupInferenceCancelled(params),
        assertVerifiedEnrollment(verifiedEnrollmentId) {
          if (verifiedEnrollmentId !== enrollmentId) {
            throw new SetupInferenceOwnerDriftError(
              "The runtime did not verify the pending native enrollment.",
            );
          }
        },
      };
      params.onNativeEnrollmentStaged?.();
    },
    defer(
      register: NonNullable<ActivateSetupInferenceParams["onActivationCompletion"]>,
      complete: () => Promise<boolean>,
    ) {
      register(async () => {
        try {
          return await complete();
        } finally {
          await release();
        }
      });
      deferred = true;
    },
    async [Symbol.asyncDispose]() {
      if (!deferred) {
        await release();
      }
    },
  };
}
