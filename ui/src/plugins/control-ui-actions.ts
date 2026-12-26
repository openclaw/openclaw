import type { BoardGetParams } from "@openclaw/gateway-protocol";
import type {
  ControlUiAction,
  ControlUiDraftProposal,
  ControlUiSession,
} from "../../../src/plugin-sdk/control-ui.js";
import type { PluginSessionMenuAction } from "../components/session-menu-solid.tsx";
import { i18n } from "../i18n/lib/translate.ts";
import type { ComposerTasks } from "../lib/chat/composer-tasks.runtime.ts";
import { formatUiError } from "../lib/format-error.ts";
import type { ControlUiPluginCapability } from "./control-ui-capability.ts";
import { clonePluginSession, scopeControlUiHost } from "./control-ui-scope.ts";

export type PluginActionItem = {
  key: string;
  pluginId: string;
  pluginName: string;
  label: string;
  icon: import("../components/icon-data.ts").IconName;
  disabled: boolean;
  running: boolean;
  run: () => void;
};
export type BindPluginActions = (read: () => readonly PluginActionItem[]) => () => void;

export type ControlUiComposerDraft = {
  draft: string;
  getDraft?: () => string;
  hasAttachments: () => boolean;
  onDraftChange: (next: string) => void;
  tasks: () => ComposerTasks | null;
  loadTasks: () => Promise<ComposerTasks>;
};

export function pluginSessionMenuActions(
  runtime: ControlUiPluginCapability,
  session: ControlUiSession,
): PluginSessionMenuAction[] {
  return runtime
    .registrations("actions")
    .filter((entry) => entry.value.placement === "session")
    .flatMap((entry) => {
      try {
        const state = entry.value.resolve?.({
          sessionKey: session.key,
          agentId: session.agentId,
          session: clonePluginSession(session),
        });
        return state?.hidden
          ? []
          : [
              {
                id: entry.key,
                label: state?.label ?? entry.value.label,
                disabled: state?.disabled,
              },
            ];
      } catch (error) {
        runtime.reportError(entry.pluginId, error);
        return [];
      }
    });
}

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
    session: params.session ? clonePluginSession(params.session) : undefined,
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
  const checkComposer = () => {
    if (signal.aborted || params.isCurrent?.() === false) {
      throw new Error("This plugin UI view has ended.");
    }
  };
  const tasks: ReturnType<ComposerTasks["start"]>[] = [];
  const owner = composer ? await composer.loadTasks() : undefined;
  try {
    await invoke({
      ...context,
      host: scopeControlUiHost(entry.host, signal, params.isCurrent),
      signal,
      composer: composer &&
        owner && {
          get draft() {
            checkComposer();
            return composer.getDraft?.() ?? composer.draft;
          },
          get hasAttachments() {
            checkComposer();
            return composer.hasAttachments();
          },
          setDraft: (text: string) => {
            checkComposer();
            composer.onDraftChange(text);
          },
          startTask: ({ title, startedAt }: { title: string; startedAt?: number }) => {
            checkComposer();
            const task = owner.start({
              title,
              startedAt,
              signal,
              actionKey: entry.key,
              retry: params.retry,
            });
            tasks.push(task);
            return task;
          },
          propose: async (text: string, proposal: ControlUiDraftProposal) => {
            checkComposer();
            return owner.offer(text, proposal, signal);
          },
        },
    });
  } catch (error) {
    const latest = tasks.at(-1);
    if (!latest) {
      throw error;
    }
    if (latest.signal.aborted) {
      return;
    }
    if (!latest.fail(formatUiError(error))) {
      throw error;
    }
  }
  check();
}
