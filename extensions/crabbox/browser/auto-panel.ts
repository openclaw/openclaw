import type { ControlUiAccessory } from "openclaw/plugin-sdk/control-ui";
import { consoleTools } from "../src/console/catalog.js";
import { record } from "../src/console/lease.js";

const names = new Set(["crabbox", ...consoleTools.map((t) => t.name)]);
type Target = { agentId: string; sessionKey: string };
type Conversation = Target & { sessionId?: string; lifecycleRevision?: string };
type View = Conversation & {
  presented: boolean;
  visible: boolean;
  placement: unknown;
};
export type ToolActivity = Conversation & {
  name: string;
  state: "running" | "finished" | "failed";
};
type Activity = ToolActivity & { call: string; run: string };
export function activityForSession(
  value: ToolActivity | undefined,
  current: { sessionKey: string; agentId?: string; sessionId?: string; lifecycleRevision?: string },
) {
  return value?.sessionId &&
    value.lifecycleRevision &&
    value.sessionKey === current.sessionKey &&
    value.agentId === current.agentId &&
    value.sessionId === current.sessionId &&
    value.lifecycleRevision === current.lifecycleRevision
    ? value
    : undefined;
}
function active(value: unknown) {
  return record(value) && value.providerId === "crabbox" && value.state === "active";
}

export function watchCrabboxCalls(
  current: () => View,
  open: (target: Target) => void,
  notify?: (activity: ToolActivity) => void,
  lookup?: (key: string) => Promise<unknown>,
) {
  const handled = new Set<string>();
  let latest: Activity | undefined;
  let resolution: { run: string; response: Promise<unknown> } | undefined;
  function remember(run: string) {
    handled.add(run);
    if (handled.size > 64) {
      const first = handled.values().next();
      if (!first.done) {
        handled.delete(first.value);
      }
    }
  }
  function show(item: Activity) {
    const { sessionKey, sessionId, lifecycleRevision, agentId, name, state, run } = item;
    notify?.({ sessionKey, sessionId, lifecycleRevision, agentId, name, state });
    if (!handled.has(run)) {
      remember(run);
      open({ sessionKey, agentId });
    }
  }
  return (event: unknown) => {
    if (!record(event) || !record(event.data) || typeof event.runId !== "string" || !event.runId) {
      return;
    }
    const { data, runId } = event;
    if (
      (event.stream !== "tool" && !(event.stream === "item" && data.kind === "tool")) ||
      data.display === false
    ) {
      return;
    }
    const call = data.toolCallId ?? data.itemId;
    if (
      typeof call !== "string" ||
      !call ||
      !(data.phase === "start" || data.phase === "result" || data.phase === "end")
    ) {
      return;
    }
    const { sessionKey, agentId, presented, visible, placement, sessionId, lifecycleRevision } =
      current();
    if (
      !presented ||
      !visible ||
      !sessionKey ||
      event.sessionKey !== sessionKey ||
      (event.agentId !== undefined && event.agentId !== agentId) ||
      (sessionId && event.sessionId !== undefined && event.sessionId !== sessionId) ||
      (lifecycleRevision &&
        event.lifecycleRevision !== undefined &&
        event.lifecycleRevision !== lifecycleRevision)
    ) {
      return;
    }
    const run = JSON.stringify([sessionKey, sessionId, lifecycleRevision, runId]);
    if (data.phase !== "start") {
      if (latest?.run === run && latest.call === call) {
        latest.state = data.isError === true ? "failed" : "finished";
        if (handled.has(run)) {
          show(latest);
          latest = undefined;
        }
      }
      return;
    }
    const name = data.name;
    if (typeof name !== "string" || !name) {
      return;
    }
    const args = record(data.args) ? data.args : {};
    if (
      name === "screen" ||
      name === "portal" ||
      name === "computer" ||
      args.presentation === "desktop" ||
      args.presentation === "portal"
    ) {
      remember(run);
      latest = undefined;
      return;
    }
    const item: Activity = {
      sessionKey,
      agentId,
      run,
      call,
      sessionId,
      lifecycleRevision,
      name: name.slice(0, 80),
      state: "running",
    };
    if (active(placement) || names.has(name)) {
      latest = item;
      show(item);
      return;
    }
    if (placement || !lookup || handled.has(run)) {
      return;
    }
    latest = item;
    if (resolution?.run !== run) {
      resolution = { run, response: lookup(sessionKey) };
    }
    void resolution.response
      .then((value) => {
        if (latest !== item || handled.has(run) || !record(value) || !record(value.session)) {
          return;
        }
        const view = current();
        if (
          view.sessionKey !== sessionKey ||
          view.agentId !== agentId ||
          !view.presented ||
          !view.visible ||
          view.lifecycleRevision !== lifecycleRevision ||
          (lifecycleRevision && value.session.lifecycleRevision !== lifecycleRevision) ||
          (sessionId && sessionId !== value.session.sessionId) ||
          (view.sessionId && view.sessionId !== value.session.sessionId)
        ) {
          return;
        }
        if (active(view.placement ?? value.session.placement)) {
          if (
            typeof value.session.sessionId === "string" &&
            typeof value.session.lifecycleRevision === "string"
          ) {
            item.sessionId = value.session.sessionId;
            item.lifecycleRevision = value.session.lifecycleRevision;
          }
          show(item);
        }
      })
      .catch(() => {});
  };
}

export function createPanelTrigger(notify: (activity: ToolActivity) => void): ControlUiAccessory {
  return {
    id: "tool-activity",
    placement: "session-header",
    mount(_container, initial) {
      let context = initial;
      let disposed = false;
      const receive = watchCrabboxCalls(
        () => {
          const { host, props, signal } = context;
          const agentId = props.agentId ?? props.sessionKey.match(/^agent:([^:]+):/u)?.[1] ?? "";
          if (
            disposed ||
            signal.aborted ||
            !context.presented ||
            !host.connection.connected ||
            !host.connection.canRead
          ) {
            return {
              agentId,
              sessionKey: props.sessionKey,
              presented: false,
              visible: false,
              placement: undefined,
            };
          }
          const row = host.sessions.rows.find((item) => item.key === props.sessionKey);
          return {
            agentId,
            sessionKey: props.sessionKey,
            sessionId: row?.sessionId,
            lifecycleRevision: row?.lifecycleRevision,
            placement: row && "placement" in row ? row.placement : undefined,
            presented: true,
            visible:
              document.visibilityState === "visible" &&
              host.sessions.normalizeKey(host.sessions.selectedKey) ===
                host.sessions.normalizeKey(props.sessionKey),
          };
        },
        (target) => context.host.ui.openPanel("console", target),
        notify,
        (key) => context.host.request("sessions.describe", { key }),
      );
      const stops = ["agent", "session.tool"].map((name) => initial.host.onEvent(name, receive));
      return {
        update(next) {
          context = next;
        },
        dispose() {
          disposed = true;
          for (const stop of stops) {
            stop();
          }
        },
      };
    },
  };
}
