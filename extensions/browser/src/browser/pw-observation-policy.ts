import type { BrowserObservationSource } from "./cdp-observation-source.js";
import {
  assertBrowserNavigationAllowed,
  type BrowserNavigationPolicyOptions,
} from "./navigation-guard.js";
import type { BrowserObservedState, RetainedBrowserObservedState } from "./pw-session-contracts.js";

type Observation = { observationSource?: BrowserObservationSource };
export type BrowserObservationPolicy = Pick<
  BrowserNavigationPolicyOptions,
  "ssrfPolicy" | "browserProxyMode"
> & { signal?: AbortSignal };

/** Apply the admitted request's navigation policy to the producing documents. */
async function allowedSources(entries: readonly Observation[], policy: BrowserObservationPolicy) {
  const origins = new Set(entries.flatMap((entry) => entry.observationSource ?? []));
  const allowed = new Set<string>();
  await Promise.all(
    [...origins].map(async (url) => {
      try {
        await assertBrowserNavigationAllowed({
          url,
          ssrfPolicy: policy.ssrfPolicy,
          browserProxyMode: policy.browserProxyMode,
          signal: policy.signal,
        });
        allowed.add(url);
      } catch {
        policy.signal?.throwIfAborted();
      }
    }),
  );
  policy.signal?.throwIfAborted();
  return allowed;
}

function selectObservedEntries<T extends Observation>(entries: readonly T[], allowed: Set<string>) {
  return entries
    .filter(
      ({ observationSource }) =>
        observationSource?.length && observationSource.every((origin) => allowed.has(origin)),
    )
    .map(({ observationSource: _source, ...entry }) => entry);
}

export async function filterBrowserObservations<T extends Observation>(
  entries: readonly T[],
  policy: BrowserObservationPolicy,
): Promise<Array<Omit<T, "observationSource">>> {
  return selectObservedEntries(entries, await allowedSources(entries, policy));
}

export async function filterObservedBrowserState(
  state: RetainedBrowserObservedState,
  policy: BrowserObservationPolicy,
): Promise<BrowserObservedState> {
  const allowed = await allowedSources([...state.dialogs.pending, ...state.dialogs.recent], policy);
  return {
    dialogs: {
      pending: selectObservedEntries(state.dialogs.pending, allowed),
      recent: selectObservedEntries(state.dialogs.recent, allowed),
    },
  };
}
