import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";
import type { AgentHarnessCompactParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionCommitFinalizer } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenAgyBindingStore } from "./bound-turn.js";
import {
  describeAgyModelEfforts,
  prepareAgyModelPolicy,
  type ResolveAllowedAgyModel,
} from "./catalog.js";
import type { AgyEnrollmentOwner } from "./managed-enrollment.js";

const runtime = "antigravity-native";
type SessionMutationHook = NonNullable<AgentHarnessV2["withSessionDeletion"]>;

/**
 * Forget the native cursor only after the host commits a history cut or deletion. The next
 * turn then starts a fresh native conversation carrying the retained OpenClaw branch, so the
 * discarded native lineage is never resumed. Native conversation data stays with agy.
 */
async function retireBindingAfterCommit<T>(
  openStore: OpenAgyBindingStore,
  params: Parameters<SessionMutationHook>[0],
  run: (mutation: Parameters<Parameters<SessionMutationHook>[1]>[0]) => Promise<T>,
): Promise<T> {
  params.assertCurrent();
  let committed = false;
  try {
    return await run(
      createNativeSessionCommitFinalizer({
        commit: () => {
          committed = true;
        },
        rollback: () => undefined,
      }),
    );
  } finally {
    if (committed) {
      params.assertCurrent();
      await openStore(params.assertCurrent).delete(params.sessionId);
    }
  }
}

export function createAntigravityAccountHarness(
  openStore: OpenAgyBindingStore,
  enrollment: AgyEnrollmentOwner,
  resolveAllowedModelRef: ResolveAllowedAgyModel,
): AgentHarnessV2 {
  const lifetime = new AbortController();
  return {
    id: runtime,
    label: "Google Antigravity",
    authBootstrap: "harness",
    autoSelection: { providerIds: [] },
    executionEnvironment: "host-only",
    hostToolAuthority: "exclusive",
    conversationToolPolicySupport: "exact",
    interruptedRestartRecovery: "explicit-resume",
    supports: ({ requestedRuntime, provider, modelProvider }) => {
      if (requestedRuntime !== runtime || provider !== runtime) {
        return {
          supported: false,
          reason: "Antigravity requires its explicit native account route.",
        };
      }
      if (modelProvider?.requestTransportOverrides === "present") {
        return {
          supported: false,
          reason: "Antigravity cannot apply model request transport overrides.",
        };
      }
      return { supported: true };
    },
    async verifySetup(ctx) {
      if (ctx.provider !== runtime || !ctx.pendingEnrollmentGeneration) {
        throw new Error("Use Models to stage a managed Antigravity sign-in for this agent.");
      }
      await enrollment.verify({ ...ctx, generation: ctx.pendingEnrollmentGeneration });
      ctx.bindEnrollmentGeneration(ctx.pendingEnrollmentGeneration, {
        verification: "inference",
      });
    },
    async activateSetupEnrollment(ctx) {
      const generation = ctx.enrollmentGeneration;
      const verified = await enrollment.verify({ ...ctx, generation });
      ctx.assertCurrent();
      return enrollment.promote({ ...ctx, generation, ...verified });
    },
    async hasSavedCatalogModel({ agentId, agentDir, provider, modelId }) {
      if (provider !== runtime) {
        return undefined;
      }
      const assertActive = () => lifetime.signal.throwIfAborted();
      assertActive();
      const account = await enrollment.lookup({ agentId, agentDir }, assertActive);
      return account?.models.some(({ id }) => id === modelId) ?? false;
    },
    async loadModelCatalog({ config, agentId, agentDir }) {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
      try {
        const models = await enrollment.refresh({ agentId, agentDir }, signal);
        signal.throwIfAborted();
        const effortProfiles = describeAgyModelEfforts(models);
        const allows = prepareAgyModelPolicy({
          cfg: config,
          agentId,
          models,
          resolveAllowedModelRef,
        });
        const allowed = new Set([...effortProfiles.keys()].filter(allows));
        return {
          entries: models.map(({ id, label }) => {
            const effort = effortProfiles.get(id);
            const levels = effort
              ? [...effort.variants]
                  .filter(([, variant]) => variant === id || allowed.has(variant))
                  .map(([level]) => level)
              : [];
            const entry: ModelCatalogEntry = {
              provider: runtime,
              id,
              name: label,
              nativeRuntime: runtime,
              reasoning: levels.length > 1,
            };
            if (effort) {
              entry.compat = {
                thinkingLevels: levels,
                defaultThinkingLevel: effort.defaultLevel,
                thinkingRequired: true,
              };
            }
            return entry;
          }),
          outcomes: [{ provider: runtime, status: "ready" }],
        };
      } catch {
        lifetime.signal.throwIfAborted();
        return { entries: [], outcomes: [{ provider: runtime, status: "unavailable" }] };
      }
    },
    dispose() {
      lifetime.abort();
    },
    async runAttempt(params) {
      const { runAccountAttempt } = await import("./account-turn.js");
      return runAccountAttempt(params, openStore, enrollment, resolveAllowedModelRef);
    },
    async compact(
      params: AgentHarnessCompactParams &
        Partial<Pick<AgentHarnessCompactParams<2>, "hostCapabilities">>,
    ) {
      const capabilities = params.hostCapabilities;
      if (!capabilities?.compactTranscript) {
        return {
          ok: false,
          compacted: false,
          reason: "Antigravity needs the admitted host checkpoint operation to compact this chat.",
        };
      }
      const { summarizeAgyCheckpoint } = await import("./account-compaction.js");
      return capabilities.compactTranscript((request) =>
        summarizeAgyCheckpoint(params, request, capabilities.assertActive, openStore, enrollment),
      );
    },
    withSessionContextReset: (params, run) => retireBindingAfterCommit(openStore, params, run),
    withSessionDeletion: (params, run) => retireBindingAfterCommit(openStore, params, run),
    async reset(params) {
      if (params.sessionId) {
        await openStore().delete(params.sessionId);
      }
    },
  };
}
