import { resolve } from "node:path";
import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { managedNativeAgent } from "./native-policy.js";
import type { AgyCatalog } from "./catalog.js";
import { isAgyConversationId, runAgyTurn, type AgyTurnResult } from "./turn.js";

/** Values supplied by the admitted route, not inferred from environment variables. */
export type AgyRoute = Readonly<{
  backend: "account" | "gemini-key";
  agentId: string;
  /** Opaque identity of the prepared profile/placement, never key material. */
  profile: string;
  model: string;
}>;

export type AgySessionBinding = {
  version: 2;
  route: AgyRoute;
  workspace: string;
  conversationId: string;
  /** The creation profile of a native conversation ready to resume. */
  nativeToolProfile?: string;
  /** Existing rows without this value cannot prove they belong to the active branch. */
  transcriptGeneration?: string;
  /** Atomically updated with host checkpoints; absent on bindings written before compaction. */
  compactionCount?: number;
};

type BindingStore = Pick<
  PluginStateKeyedStore<AgySessionBinding, 2>,
  "lookup" | "observe" | "compareAndApply" | "delete"
>;

/** Opens the binding store under the caller's current authority. */
export type OpenAgyBindingStore = (assertCurrent?: () => void) => BindingStore;

type ReadCheckpoint = NonNullable<
  Parameters<AgentHarnessV2["runAttempt"]>[0]["hostCapabilities"]["readTranscriptCheckpoint"]
>;

type WireOptions = Parameters<typeof runAgyTurn>[0];
type OwnedPlacement = AsyncDisposable & { readonly open: WireOptions["open"] };

type BoundAgyTurnOptions = Pick<WireOptions, "prompt" | "signal" | "assertCurrent" | "onDelta"> & {
  /** Core serializes runs and reset for this canonical OpenClaw session. */
  sessionId: string;
  readTranscriptCheckpoint: ReadCheckpoint;
  workspace: string;
  route: AgyRoute;
  catalog: Readonly<Pick<AgyRoute, "backend" | "agentId" | "profile"> & { models: AgyCatalog }>;
  nativeModel?: string;
  store: Pick<BindingStore, "observe" | "compareAndApply">;
  onPromptReady?: () => void;
  /** Context a fresh native conversation must carry; throws when it cannot be restored. */
  restoreContext: () => Promise<string>;
  /** The placement owner admits the selected route without exposing ambient host env.
   * Disposal joins bridge cleanup and any admitted host operations, even if the child never starts.
   */
  preparePlacement: (
    conversationId: string | undefined,
  ) => OwnedPlacement | Promise<OwnedPlacement>;
};

export function matchesAgySessionRoute(
  binding: AgySessionBinding,
  workspace: string,
  route: AgyRoute,
) {
  return (
    binding.version === 2 &&
    isAgyConversationId(binding.conversationId) &&
    binding.workspace === workspace &&
    binding.route?.backend === route.backend &&
    binding.route.agentId === route.agentId &&
    binding.route.profile === route.profile &&
    binding.route.model === route.model
  );
}

export async function runBoundAgyTurn(options: BoundAgyTurnOptions): Promise<AgyTurnResult> {
  const { route, store, sessionId } = options;
  const workspace = resolve(options.workspace);
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  assertCurrent();
  if (
    options.catalog.backend !== route.backend ||
    options.catalog.agentId !== route.agentId ||
    options.catalog.profile !== route.profile ||
    !options.catalog.models.some(({ id }) => id === route.model)
  ) {
    throw new Error("The selected Antigravity model is not in this profile's catalog.");
  }
  const { value: previous, comparison } = await store.observe(sessionId);
  assertCurrent();
  if (previous && !matchesAgySessionRoute(previous, workspace, route)) {
    throw new Error(
      "The Antigravity session no longer matches its agent, workspace, profile, or model. Start a new session explicitly.",
    );
  }
  const checkpoint = await options.readTranscriptCheckpoint();
  assertCurrent();
  // Stock retains native tools from creation even when resume acknowledges a
  // different agent. Only a binding minted under this profile can be resumed.
  const reusable =
    previous?.nativeToolProfile === managedNativeAgent &&
    checkpoint.matches({
      generation: previous.transcriptGeneration,
      compactionCount: previous.compactionCount,
    });
  const conversationToResume = reusable ? previous.conversationId : undefined;
  const context = reusable ? "" : await options.restoreContext();
  assertCurrent();
  await using placement = await options.preparePlacement(conversationToResume);
  assertCurrent();
  const result = await runAgyTurn({
    open: placement.open,
    requestedModel: options.nativeModel ?? route.model,
    expectedConversationId: conversationToResume,
    expectedAgent: managedNativeAgent,
    prompt: context ? `${context}\n\n${options.prompt}` : options.prompt,
    signal: options.signal,
    assertCurrent,
    onDelta: options.onDelta,
    bindConversation: async ({ conversationId }) => {
      if (!reusable) {
        if (conversationId === previous?.conversationId) {
          throw new Error("Antigravity reopened the old native conversation. No prompt was sent.");
        }
        assertCurrent();
        const committed = await store.compareAndApply(sessionId, comparison, {
          operation: "update",
          action: "set",
          value: {
            version: 2,
            route,
            workspace,
            conversationId,
            ...(!context && { nativeToolProfile: managedNativeAgent }),
            transcriptGeneration: checkpoint.generation,
            compactionCount: checkpoint.compactionCount,
          },
        });
        if (committed.status !== "applied") {
          throw new Error(
            "The Antigravity session was bound by another operation. No prompt was sent.",
          );
        }
        assertCurrent();
      }
      options.onPromptReady?.();
    },
  });
  if (context) {
    // A stop between binding and sending retained history leaves the reserved
    // conversation ineligible to resume. Certify it only after native settlement.
    assertCurrent();
    const { value, comparison: pendingComparison } = await store.observe(sessionId);
    if (value?.conversationId !== result.conversationId) {
      throw new Error("The Antigravity session changed before history recovery settled.");
    }
    assertCurrent();
    const committed = await store.compareAndApply(sessionId, pendingComparison, {
      operation: "update",
      action: "set",
      value: { ...value, nativeToolProfile: managedNativeAgent },
    });
    if (committed.status !== "applied") {
      throw new Error("The Antigravity session changed before history recovery settled.");
    }
  }
  return result;
}
