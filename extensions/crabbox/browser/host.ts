import type { ControlUiAccessory } from "openclaw/plugin-sdk/control-ui";
import { describeAction } from "../src/console/catalog.js";
import { scalar } from "../src/console/lease.js";
import { watchCrabboxCalls, type ToolActivity } from "./auto-panel.js";
import { invoke, type Params, type Request, type Target } from "./client.js";

export function submitCli(request: Request, target: Target, args: Params) {
  const name = ["recent", "get", "cancel"].includes(scalar(args.action))
    ? "crabbox_activity"
    : ["catalog", "describe", "help"].includes(scalar(args.action))
      ? "crabbox_guide"
      : describeAction(args.action).tool;
  return invoke(request, target, name, args);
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
