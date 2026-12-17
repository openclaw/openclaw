import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  CodexHistoryRejection,
  codexHistoryRejectionReason,
  type CodexHistoryRejectionReason,
} from "./history-rejection.js";
import type { JsonValue } from "./protocol.js";
import type { CodexBindingWithCurrent } from "./session-binding.js";
import type { CodexMirroredSessionHistoryTarget } from "./session-history.js";
import type { SettledTurnMessages } from "./settled-turn-evidence.js";

const loadSessionHistoryWorker = createLazyRuntimeModule(
  () => import("../../session-history-worker-runtime.js"),
);

type CodexSettledTurnSelection = {
  model: string;
  modelProvider?: string;
  authProfileId?: string;
};

export class CodexSettledTurnContext {
  readonly source = "harness";

  constructor(
    readonly data: JsonValue[],
    readonly selection: CodexSettledTurnSelection,
  ) {}
}

export async function captureCodexSettledTurnFinalizationContext(
  params: CodexMirroredSessionHistoryTarget &
    SettledTurnMessages &
    Partial<CodexSettledTurnSelection> & {
      signal?: AbortSignal;
      assertActive?: () => void;
      withCurrent?: CodexBindingWithCurrent;
    },
): Promise<CodexSettledTurnContext | undefined> {
  let reason: CodexHistoryRejectionReason;
  try {
    params.signal?.throwIfAborted();
    params.assertActive?.();
    const { model, modelProvider, authProfileId } = params;
    if (!model) {
      throw new CodexHistoryRejection("model_unavailable");
    }
    const { projectCodexSettledHistoryInWorker } = await loadSessionHistoryWorker();
    const result = await projectCodexSettledHistoryInWorker(params, params.signal);
    params.signal?.throwIfAborted();
    params.assertActive?.();
    if (result.status === "ok") {
      const consume = () => {
        params.signal?.throwIfAborted();
        params.assertActive?.();
        return new CodexSettledTurnContext(result.value, { model, modelProvider, authProfileId });
      };
      return params.withCurrent ? await params.withCurrent(consume) : consume();
    }
    reason = result.reason;
  } catch (error) {
    reason = params.signal?.aborted ? "cancelled" : codexHistoryRejectionReason(error);
  }
  embeddedAgentLog.warn("codex settled-turn finalization context capture failed", { reason });
  return undefined;
}
