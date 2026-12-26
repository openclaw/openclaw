import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  LobsterCheckpointCaller,
  LobsterCheckpointProvenance,
} from "./lobster-checkpoint-provenance.js";
import type { LobsterCallerGrant } from "./lobster-runner.js";

/** Recorded alongside operator scopes when the host let the caller override models. */
const MODEL_OVERRIDE_AUTHORITY = "model-override";

/**
 * The embedded route spends the gateway's own model authority through the host
 * completion API, so it is only valid for work the gateway is handling. Follow
 * the established plugin runtime pattern and require the request scope the
 * gateway binds for the duration of a request, which is what the host completion
 * API authorizes against. A run outside that scope has no gateway authority to
 * spend, so it is refused rather than served by ambient credentials.
 */
function embeddedRouteRunsInGateway(): boolean {
  return Boolean(getPluginRuntimeGatewayRequestScope());
}

/**
 * The host check behind a saved LLM answer. A saved answer is disclosure, so it
 * needs what a live request needs: the gateway request must be bound, its
 * admitted grant must hold, and the connection's authority must be current.
 * Called only by admitLobsterCaller, once per run or resume.
 */
export async function authorizeSavedAnswerForCaller(): Promise<void> {
  const scope = getPluginRuntimeGatewayRequestScope();
  if (!scope) {
    throw new Error(
      "lobster saved LLM answer requires the gateway request scope; it is not shown outside a gateway request",
    );
  }
  if (!scope.revalidate && !scope.hasCurrentClientAuthority) {
    throw new Error("lobster saved LLM answer requires a host authority checker");
  }
  scope.signal?.throwIfAborted();
  await scope.revalidate?.();
  scope.signal?.throwIfAborted();
  if (scope.hasCurrentClientAuthority && !scope.hasCurrentClientAuthority()) {
    throw new Error(
      "lobster saved LLM answer refused: the caller's authority is no longer current",
    );
  }
}

/**
 * The calling agent and the authority the current gateway request carries: its
 * operator scopes, and whether the host lets it override models. Recorded when
 * an embedded stage runs, because that stage spent exactly this authority.
 */
export function describeCurrentCaller(agentId: string | undefined): LobsterCheckpointCaller {
  const client = getPluginRuntimeGatewayRequestScope()?.client;
  const scopes = client?.connect?.scopes;
  const authority = new Set(
    Array.isArray(scopes) ? scopes.filter((scope) => typeof scope === "string") : [],
  );
  if (client?.internal?.allowModelOverride === true) {
    authority.add(MODEL_OVERRIDE_AUTHORITY);
  }
  const trimmed = agentId?.trim();
  return { ...(trimmed ? { agentId: trimmed } : {}), authority: [...authority].toSorted() };
}

/**
 * Decide the caller's authority once, when a run or resume starts, and return a
 * decision the stages read without asking the host again. The host check runs
 * here and nowhere else. A refusal is kept rather than thrown, because a run that
 * never returns a saved answer does not need it; every saved answer and every
 * checkpoint that holds LLM output is then refused with that reason.
 */
export async function admitLobsterCaller(
  callerAgentId: string | undefined,
): Promise<LobsterCallerGrant> {
  let refusal: { error: unknown } | undefined;
  try {
    await authorizeSavedAnswerForCaller();
  } catch (error) {
    refusal = { error };
  }
  const caller = describeCurrentCaller(callerAgentId);
  const assertSavedAnswer = (): void => {
    if (refusal) {
      throw refusal.error;
    }
  };
  return Object.freeze({
    caller,
    assertSavedAnswer,
    assertCheckpoint: (provenance: LobsterCheckpointProvenance | undefined) =>
      assertCheckpointForCaller(provenance, caller, assertSavedAnswer),
  });
}

/**
 * Decide whether the admitted caller may resume what a checkpoint stored, before
 * Lobster discloses or consumes it. Output from an LLM stage needs the same
 * admission as a saved answer; output from an embedded stage also stays with the
 * agent it was produced for, and with a caller who holds every authority the
 * producing caller held. A checkpoint with no record cannot be shown to carry no
 * model output, so it is treated as carrying a saved answer.
 */
function assertCheckpointForCaller(
  provenance: LobsterCheckpointProvenance | undefined,
  current: LobsterCheckpointCaller,
  assertSavedAnswer: () => void,
): void {
  if (provenance && !provenance.untrackedOrigin && provenance.stages.length === 0) {
    return;
  }
  assertSavedAnswer();
  if (!provenance?.stages.some((stage) => stage.provider === "embedded")) {
    return;
  }
  const producer = provenance.caller;
  if (!producer?.agentId || producer.agentId !== current.agentId) {
    throw new Error(
      "lobster checkpoint refused: its embedded LLM output was produced for another agent",
    );
  }
  const held = new Set(current.authority);
  const missing = producer.authority.filter((entry) => !held.has(entry));
  if (missing.length > 0) {
    throw new Error(
      `lobster checkpoint refused: the caller no longer holds ${missing.join(", ")}, which produced its embedded LLM output`,
    );
  }
}

export function assertEmbeddedRouteRunsInGateway(): void {
  if (!embeddedRouteRunsInGateway()) {
    throw new Error(
      "lobster llm.invoke embedded route requires the gateway request scope; it cannot run outside the gateway process",
    );
  }
}
