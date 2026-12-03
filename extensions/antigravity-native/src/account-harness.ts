import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";
import type { AgentHarnessCompactParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionCommitFinalizer } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { scopeAgyTurnBindingStore, type OpenAgyBindingStore } from "./bound-turn.js";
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
      const models = await enrollment.verify({ ...ctx, generation });
      ctx.assertCurrent();
      return enrollment.promote({ ...ctx, generation, models });
    },
    async loadModelCatalog({ agentId, agentDir }) {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
      try {
        const models = await enrollment.refresh({ agentId, agentDir }, signal);
        signal.throwIfAborted();
        return {
          entries: models.map(({ id, label }) => ({
            provider: runtime,
            id,
            name: label,
            nativeRuntime: runtime,
          })),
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
      return runAccountAttempt(
        params,
        scopeAgyTurnBindingStore(openStore, params.sessionTarget),
        enrollment,
      );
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
