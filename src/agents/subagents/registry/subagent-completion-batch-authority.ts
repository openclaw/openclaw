import { isDeepStrictEqual } from "node:util";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { hasSameRequesterOrigin } from "../../requester-origin.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import type { SubagentCompletionCustody } from "./subagent-registry-memory.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";

export function isSubagentCancellationNotice(entry: SubagentRunRecord): boolean {
  return (
    entry.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
    entry.execution.outcome?.status === "error"
  );
}

export function assertRequiredCompletionCustody(
  entry: SubagentRunRecord,
  custody: SubagentCompletionCustody["authority"] | undefined,
): void {
  if (entry.requiresCompletionAuthority) {
    if (!custody?.operatorAuthority?.participationCeiling) {
      throw new Error("Constrained completion requires current original-source custody.");
    }
    custody.signal.throwIfAborted();
    custody.assertCurrent();
  }
}

function sameCompletionAuthority(
  first: SubagentCompletionCustody["authority"] | undefined,
  source: SubagentCompletionCustody["authority"] | undefined,
): boolean {
  return (
    source?.runtimePolicySessionKey === first?.runtimePolicySessionKey &&
    source?.requesterCwd === first?.requesterCwd &&
    source?.operatorAuthority?.source === first?.operatorAuthority?.source &&
    source?.operatorAuthority?.invocation === first?.operatorAuthority?.invocation &&
    isDeepStrictEqual(
      source?.operatorAuthority?.participationCeiling,
      first?.operatorAuthority?.participationCeiling,
    ) &&
    isDeepStrictEqual(source?.operatorAuthority?.scopes, first?.operatorAuthority?.scopes) &&
    isDeepStrictEqual(source?.scopes, first?.scopes)
  );
}

function hasSharedRequester(
  sources: readonly (SubagentCompletionCustody["authority"] | undefined)[],
): boolean {
  const first = sources[0]?.requesterOrigin;
  return sources.every((source) =>
    first && source?.requesterOrigin
      ? hasSameRequesterOrigin(first, source.requesterOrigin)
      : first === source?.requesterOrigin,
  );
}

export function selectCompletionAuthorityBatch(
  observed: readonly SubagentRunRecord[],
  anchor: SubagentRunRecord,
  custodies: ReadonlyMap<object, SubagentCompletionCustody>,
  retired: Pick<WeakMap<object, "retired" | "restored">, "get">,
): SubagentRunRecord[] {
  const first = custodies.get(getSubagentRunRuntimeKey(anchor))?.authority;
  const anchorResolver = getGatewayContextResolver(anchor);
  const gateway = anchorResolver && getCanonicalGatewayContextResolver(anchorResolver);
  const retirement = retired.get(getSubagentRunRuntimeKey(anchor));
  return observed.filter((entry) => {
    const source = custodies.get(getSubagentRunRuntimeKey(entry))?.authority;
    const resolver = getGatewayContextResolver(entry);
    return (
      retired.get(getSubagentRunRuntimeKey(entry)) === retirement &&
      (resolver && getCanonicalGatewayContextResolver(resolver)) === gateway &&
      sameCompletionAuthority(first, source)
    );
  });
}

export function runWithSubagentCompletionBatchAuthority<T>(
  params: {
    batch: readonly SubagentRunRecord[];
    custodies: ReadonlyMap<object, SubagentCompletionCustody>;
    assertCurrent: (entry: SubagentRunRecord) => void;
    runWithAuthority: (
      entry: SubagentRunRecord,
      run: (authority?: SubagentCompletionCustody["authority"]) => T,
    ) => T;
  },
  run: (authority?: SubagentCompletionCustody["authority"], requesterCwd?: string) => T,
): T {
  const { batch, custodies } = params;
  batch.forEach((entry) => {
    params.assertCurrent(entry);
    assertRequiredCompletionCustody(
      entry,
      custodies.get(getSubagentRunRuntimeKey(entry))?.authority,
    );
  });
  const resultEntry = batch.find((entry) => !isSubagentCancellationNotice(entry));
  const anchor = resultEntry ?? batch[0];
  const first = anchor && custodies.get(getSubagentRunRuntimeKey(anchor))?.authority;
  const sources = batch.map((entry) => custodies.get(getSubagentRunRuntimeKey(entry))?.authority);
  const shared =
    first !== undefined &&
    (resultEntry !== undefined || first.operatorAuthority !== undefined) &&
    sources.every(
      (source) => source?.signal.aborted === false && sameCompletionAuthority(first, source),
    );
  if (!shared) {
    if (sources.some((source) => source?.operatorAuthority?.participationCeiling)) {
      throw new Error("Participant completion custody must stay current and separate.");
    }
    return run();
  }
  const requester = hasSharedRequester(sources);
  if (resultEntry) {
    return params.runWithAuthority(resultEntry, (authority) =>
      run(requester ? authority : undefined, authority?.requesterCwd),
    );
  }
  sources.forEach((source) => source?.assertCurrent());
  return first.run(() => run(requester ? first : undefined, first.requesterCwd));
}
