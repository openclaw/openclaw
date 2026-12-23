import type { BoardGetParams } from "@openclaw/gateway-protocol";
import type {
  ControlUiAction,
  ControlUiComposerHandle,
  ControlUiSession,
} from "../../../src/plugin-sdk/control-ui.js";
import { i18n } from "../i18n/lib/translate.ts";
import type { ComposerActionDraft, ComposerTasks } from "../lib/chat/composer-tasks.runtime.ts";
import type { ControlUiPluginCapability } from "./control-ui-capability.ts";
import { scopeControlUiHost } from "./control-ui-scope.ts";

export type ComposerMenuAction = {
  key: string;
  pluginId: string;
  pluginName: string;
  label: string;
  icon: import("../components/icon-data.ts").IconName;
  disabled: boolean;
  running: boolean;
  run: () => void;
};
export type BindComposerActionMenu = (read: () => readonly ComposerMenuAction[]) => () => void;

export type ControlUiComposerDraft = ComposerActionDraft & {
  tasks: () => ComposerTasks | null;
  loadTasks: () => Promise<ComposerTasks>;
};

export async function runControlUiPluginAction(
  params: BoardGetParams & {
    runtime: ControlUiPluginCapability;
    id: string;
    messageId?: string;
    placement: ControlUiAction["placement"];
    session?: ControlUiSession;
    composer?: ControlUiComposerDraft;
    signal: AbortSignal;
    isCurrent?: () => boolean;
    retry?: () => void;
    phase?: "run" | "attach";
  },
): Promise<void> {
  if (params.placement === "message" && (!params.messageId || !params.sessionKey)) {
    throw new Error(i18n.t("pluginUi.actionSessionUnavailable"));
  }
  if (params.placement === "session" && !params.session) {
    throw new Error(i18n.t("pluginUi.actionSessionUnavailable"));
  }
  const entry = params.runtime
    .registrations("actions")
    .find(
      (candidate) => candidate.key === params.id && candidate.value.placement === params.placement,
    );
  if (!entry) {
    throw new Error(
      i18n.t(
        params.placement === "session"
          ? "pluginUi.actionInactiveSession"
          : "pluginUi.actionInactiveView",
      ),
    );
  }
  const signal = AbortSignal.any([params.signal, entry.signal]);
  const check = () => {
    signal.throwIfAborted();
    if (params.isCurrent?.() === false) {
      throw new Error("This plugin UI view has ended.");
    }
  };
  check();
  const context = {
    ...(params.placement === "message" ? { messageId: params.messageId } : {}),
    sessionKey: params.sessionKey,
    agentId: params.agentId ?? params.session?.agentId,
    session: params.session ? structuredClone(params.session) : undefined,
  };
  const composer = params.placement === "composer" ? params.composer : undefined;
  const state = entry.value.resolve?.({
    ...context,
    draft: composer && (composer.getDraft?.() ?? composer.draft),
  });
  check();
  const invoke = params.phase === "attach" ? entry.value.attach : entry.value.run;
  if (!invoke) {
    return;
  }
  if (state?.hidden || (state?.disabled && params.phase !== "attach")) {
    throw new Error(
      i18n.t(
        params.placement === "session"
          ? "pluginUi.actionUnavailableSession"
          : "pluginUi.actionUnavailableView",
      ),
    );
  }
  const run = (handle?: ControlUiComposerHandle) =>
    invoke({
      ...context,
      host: scopeControlUiHost(entry.host, signal, params.isCurrent),
      signal,
      composer: handle,
    });
  if (composer) {
    const owner = await composer.loadTasks();
    return owner.runPluginAction({
      composer,
      signal,
      actionKey: entry.key,
      retry: params.retry,
      isCurrent: params.isCurrent,
      invoke: run,
      check,
    });
  }
  await run();
  check();
}
