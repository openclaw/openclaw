import { action, affects, createMemo, createOptimistic, mapArray, refresh } from "solid-js";
import type { ApplicationGatewaySnapshot } from "../../../app/gateway.ts";
import { canPresentGatewayMethod } from "../../../lib/gateway-methods.ts";
import { projectSource } from "../../../lib/reactive/projection.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { ProcessesPanelData, type ProcessIdentity } from "../processes-panel-data.ts";

export function createBackgroundProcessRows(
  props: () => Pick<
    ChatProps,
    | "applicationContext"
    | "onOpenProcesses"
    | "currentAgentId"
    | "sessionKey"
    | "selectedSession"
    | "backgroundWorkflows"
  >,
  presented: () => boolean,
) {
  const target = createMemo(
    () => {
      const chat = props();
      if (!presented() || !chat.applicationContext || !chat.onOpenProcesses) {
        return undefined;
      }
      return { context: chat.applicationContext, agentId: chat.currentAgentId ?? "main" };
    },
    {
      equals: (a, b) => a?.context === b?.context && a?.agentId === b?.agentId,
    },
  );
  const sources = mapArray(
    () => {
      const scope = target();
      if (!scope) {
        return [];
      }
      const chat = props();
      const keys = chat.selectedSession?.backgroundProcessCount ? [chat.sessionKey] : [];
      for (const task of chat.backgroundWorkflows ?? []) {
        if (task.backgroundProcessCount && task.agentId === scope.agentId) {
          keys.push(task.sessionKey);
        }
      }
      return keys;
    },
    (sessionKey) => {
      const source = createMemo(() => {
        const scope = target();
        if (!scope) {
          return undefined;
        }
        let data: ProcessesPanelData | undefined;
        return projectSource(scope, {
          read: () => data,
          subscribe: ({ context, agentId }, notify) => {
            data = new ProcessesPanelData(context, notify);
            data.sync({ sessionKey, agentId, presented: true });
            return () => data?.dispose();
          },
          equality: "revision",
        });
      });
      return () => {
        const data = source()?.read();
        if (!data) {
          return [];
        }
        const { rows, stopping } = data.snapshot;
        return rows
          .filter((row) => row.directCommand && row.status === "running")
          .map((row) => {
            const open = () => props().onOpenProcesses?.(row.instanceId, sessionKey);
            return {
              instanceId: row.instanceId,
              request: row.name,
              status: "running" as const,
              open,
              stop:
                row.canStop && !stopping.has(row.instanceId)
                  ? async () => {
                      await data.stop(row);
                      if (source()?.read() === data && data.snapshot.error) {
                        open();
                      }
                    }
                  : undefined,
            };
          });
      };
    },
  );
  return createMemo(() => sources().flatMap((read) => read()));
}

export function isProcessesPresentationReady(
  owner: ProcessesPanelData | undefined,
  gateway: ApplicationGatewaySnapshot | undefined,
): boolean {
  if (owner?.pendingRead) {
    return false;
  }
  if (
    gateway?.hello &&
    !canPresentGatewayMethod(gateway, "sessions.processes.list", "operator.read")
  ) {
    return true;
  }
  const snapshot = owner?.snapshot;
  return Boolean(snapshot?.hasResult || snapshot?.errorKind);
}

export function createProcessesPresentation(
  source: () => ProcessesPanelData | undefined,
  retainRows = false,
) {
  const pending = createMemo(() => ({ completion: source()?.pendingRead ?? null }), {
    equals: (a, b) => a.completion === b.completion,
  });
  const scope = createMemo(
    () => {
      const owner = source();
      return owner
        ? { owner, retired: owner.retired, connectionRetired: owner.connectionRetired }
        : undefined;
    },
    {
      equals: (a, b) =>
        a?.owner === b?.owner &&
        a?.retired === b?.retired &&
        a?.connectionRetired === b?.connectionRetired,
    },
  );
  const isCurrent = (view: NonNullable<ReturnType<typeof scope>>) => {
    const owner = source();
    return (
      view.owner === owner &&
      view.retired === owner?.retired &&
      view.connectionRetired === owner?.connectionRetired
    );
  };
  const read = createMemo(() => {
    const view = scope();
    const admitted = pending().completion;
    if (!view?.connectionRetired) {
      return Promise.resolve();
    }
    return Promise.race([admitted ?? Promise.resolve(), view.retired, view.connectionRetired]).then(
      () => {
        const snapshot = view.owner.snapshot;
        if (isCurrent(view) && snapshot.readError && (!retainRows || !snapshot.rows.length)) {
          throw new Error(snapshot.readError);
        }
      },
    );
  });

  function createStop(row: () => ProcessIdentity) {
    const presentation = createMemo(() => {
      const view = scope();
      if (!view?.connectionRetired) {
        return undefined;
      }
      const [saving, setSaving] = createOptimistic(false);
      return { ...view, saving, setSaving };
    });
    const present = action(function* (
      view: NonNullable<ReturnType<typeof presentation>>,
      admitted: Promise<void>,
      retirement: Promise<unknown>,
    ) {
      if (isCurrent(view)) {
        view.setSaving(true);
        affects(read);
      }
      yield Promise.race([admitted, retirement]);
      if (isCurrent(view)) {
        yield refresh(read);
      }
    });
    return {
      stopping: () =>
        Boolean(presentation()?.saving()) ||
        Boolean(source()?.snapshot.stopping.has(row().instanceId)),
      async stop() {
        const view = presentation();
        const currentRow = row();
        if (!view || !isCurrent(view)) {
          return;
        }
        const retirement = Promise.race([view.retired, view.connectionRetired]);
        const admitted = view.owner.stop(currentRow);
        await Promise.resolve();
        try {
          await present(view, admitted, retirement);
        } catch (error) {
          if (isCurrent(view) && !view.owner.snapshot.readError) {
            view.owner.reportStopError(currentRow, error);
          }
        }
      },
    };
  }
  return { read, scope, createStop };
}
