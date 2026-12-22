import { captureSessionEntryCurrentCheckAsyncInternal } from "../config/sessions/session-entry-current-check.js";
import {
  captureExternalSessionCommitGuard,
  composeSessionSourceAssertion,
  type PreparedSessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { projectPluginSessionEntry } from "./session-store-runtime-internal.js";

export type { PreparedSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
export type { ChannelInteractionBindingV1 } from "../plugins/runtime/runtime-session-events.js";

export async function captureSessionEntryCurrentCheckAsync(
  params: Parameters<typeof captureSessionEntryCurrentCheckAsyncInternal>[0],
) {
  const prepared = await captureSessionEntryCurrentCheckAsyncInternal(params);
  return {
    ...prepared,
    entry: prepared.entry ? projectPluginSessionEntry(prepared.entry) : undefined,
  };
}

export function composeSessionEntryCommitGuards(
  sources: readonly ((() => void) | undefined)[],
  checkHostAuthority?: (assertSources: () => void) => void,
): PreparedSessionSourceAssertion {
  return composeSessionSourceAssertion(
    sources.map(captureExternalSessionCommitGuard),
    checkHostAuthority,
  );
}

export {
  testing as __testing,
  testing,
  getSessionBindingService,
  inspectSessionBindingByConversation,
  registerSessionBindingAdapter,
  registerSessionBindingAdapterV2,
  type SessionBindingRecord,
  type SessionBindingAdapterV2,
  type SessionBindingSelectionSnapshot,
  type SessionBindingService,
  type AsyncSessionBindingService,
  type SessionBindingServiceV2,
} from "../infra/outbound/session-binding-service.js";
