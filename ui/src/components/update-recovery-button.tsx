import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, Show } from "solid-js";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { formatUiError } from "../lib/format-error.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import {
  resolveSessionNavigationAgentId,
  sessionNavigationTarget,
} from "../lib/sessions/route-navigation.ts";
import { showToast } from "../lib/toast.ts";

registerEnglishCatalog(registerUpdateActionsEnglish);

export function UpdateRecoveryButton(props: {
  context?: ApplicationContext;
  runId: string;
  kind: "investigate" | "node" | "plugins";
  onOpen?: () => void;
  fallback?: JSX.Element;
  primary?: boolean;
}) {
  const app = useOptionalApplication();
  const context = () => props.context ?? app;
  const [opening, setOpening] = createSignal(false);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const available = () => {
    const owner = context();
    const snapshot = owner && projectGateway(owner.gateway).read().snapshot;
    return (
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(props.runId) &&
      canCallGatewayMethod(snapshot, "update.runs.get", "operator.admin") &&
      readSessionMethodAccess(snapshot, { method: "sessions.create", sessionScope: true })
        .allowed &&
      canCallGatewayMethod(snapshot, "chat.send", "operator.sessions.write")
    );
  };
  async function open() {
    const owner = context();
    if (disposed || !owner || opening() || !available()) {
      return;
    }
    const { runId, kind } = props;
    const agentId = resolveSessionNavigationAgentId(owner);
    const location = owner.router.getState().location;
    const intent = owner.agentSelection.intentRevision;
    const scope = gatewayPresentationScope(owner.gateway).key;
    const current = () =>
      !disposed &&
      context() === owner &&
      props.runId === runId &&
      props.kind === kind &&
      owner.router.getState().location === location &&
      owner.agentSelection.intentRevision === intent &&
      gatewayPresentationScope(owner.gateway).key === scope &&
      available();
    setOpening(true);
    try {
      const created = await owner.sessions.createResult(
        { agentId },
        { reconciliation: "background" },
      );
      if (!created || !current()) {
        return;
      }
      const { options } = sessionNavigationTarget({
        context: owner,
        face: "chat",
        sessionKey: created.key,
        agentId,
        exactKey: true,
        focusComposer: true,
        draft: t(`updates.recovery.${kind}Draft`, { runId }),
      });
      props.onOpen?.();
      owner.navigate("chat", options);
    } catch (error) {
      if (current()) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    } finally {
      setOpening(false);
    }
  }
  return (
    <Show when={available()} fallback={props.fallback}>
      <button
        type="button"
        class={["btn btn--sm", { primary: props.primary }]}
        disabled={opening()}
        title={t(
          props.kind === "investigate"
            ? "updates.recovery.investigateHint"
            : "updates.recovery.repairHint",
        )}
        onClick={() => void open()}
      >
        {t(
          props.kind === "investigate" ? "updates.recovery.investigate" : "updates.recovery.repair",
        )}
      </button>
    </Show>
  );
}
