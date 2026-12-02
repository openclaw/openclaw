import { resolve } from "node:path";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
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
  /** Existing rows without this value cannot prove they belong to the active branch. */
  transcriptGeneration?: string;
};

/** Opens the binding store under the caller's current authority. */
export type OpenAgyBindingStore = (
  assertCurrent?: () => void,
) => Pick<PluginStateKeyedStore<AgySessionBinding, 2>, "lookup" | "registerIfAbsent" | "delete">;

type WireOptions = Parameters<typeof runAgyTurn>[0];
type OwnedPlacement = AsyncDisposable & { readonly open: WireOptions["open"] };

type BoundAgyTurnOptions = Pick<WireOptions, "prompt" | "signal" | "assertCurrent" | "onDelta"> & {
  /** Core serializes runs and reset for this canonical OpenClaw session. */
  sessionId: string;
  transcriptGeneration: string;
  workspace: string;
  route: AgyRoute;
  catalog: Readonly<Pick<AgyRoute, "backend" | "agentId" | "profile"> & { models: AgyCatalog }>;
  store: Pick<
    PluginStateKeyedStore<AgySessionBinding, 2>,
    "lookup" | "registerIfAbsent" | "delete"
  >;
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
  let previous = await store.lookup(sessionId);
  assertCurrent();
  if (
    previous &&
    (previous.version !== 2 ||
      !isAgyConversationId(previous.conversationId) ||
      previous.workspace !== workspace ||
      previous.route?.backend !== route.backend ||
      previous.route.agentId !== route.agentId ||
      previous.route.profile !== route.profile ||
      previous.route.model !== route.model)
  ) {
    throw new Error(
      "The Antigravity session no longer matches its agent, workspace, profile, or model. Start a new session explicitly.",
    );
  }
  if (previous && previous.transcriptGeneration !== options.transcriptGeneration) {
    // A committed Rewind or branch switch rotates this generation even when a
    // post-commit lifecycle callback did not retire the native binding.
    await store.delete(sessionId);
    assertCurrent();
    previous = undefined;
  }
  // Only the bound native conversation already holds the retained OpenClaw history.
  const context = previous ? "" : await options.restoreContext();
  assertCurrent();
  await using placement = await options.preparePlacement(previous?.conversationId);
  assertCurrent();
  return await runAgyTurn({
    open: placement.open,
    requestedModel: route.model,
    expectedConversationId: previous?.conversationId,
    prompt: context ? `${context}\n\n${options.prompt}` : options.prompt,
    signal: options.signal,
    assertCurrent,
    onDelta: options.onDelta,
    bindConversation: async ({ conversationId }) => {
      if (!previous) {
        assertCurrent();
        const created = await store.registerIfAbsent(sessionId, {
          version: 2,
          route,
          workspace,
          conversationId,
          transcriptGeneration: options.transcriptGeneration,
        });
        if (!created) {
          throw new Error(
            "The Antigravity session was bound by another operation. No prompt was sent.",
          );
        }
        assertCurrent();
      }
      options.onPromptReady?.();
    },
  });
}
