/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type {
  ControlUiSettingsSnapshot,
  ControlUiSettingsView,
  DoctorMemoryStatusPayload,
} from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal } from "solid-js";
import { createTranslator } from "./i18n/index.ts";
import { loadMessages } from "./i18n/locales.ts";
import { memoriesView } from "./memories.tsx";
import { createMemoryOverview, type MemoryOverviewStatus } from "./overview.tsx";

export const pluginId = "memory-core";
type StatusAction =
  | { kind: "refresh" }
  | { kind: "probe"; beforeResult: (payload: DoctorMemoryStatusPayload | null) => void };

export const settingsViews: readonly ControlUiSettingsView[] = [
  {
    placement: { section: "memory", panel: "overview" },
    mount(container, context) {
      void loadMessages(context.props.locale);
      let current = context.props;
      let active = true;
      let request: { action?: StatusAction["kind"] } | undefined;
      const [snapshot, setSnapshot] = createSignal(current, { ownedWrite: true });
      const [read, setRead] = createSignal<
        | { kind: "loading"; action?: StatusAction["kind"] }
        | { kind: "error"; error: unknown }
        | {
            kind: "ready";
            payload: DoctorMemoryStatusPayload;
            action?: StatusAction["kind"];
          }
      >({ kind: "loading" }, { ownedWrite: true });
      const scope = (value: ControlUiSettingsSnapshot) =>
        JSON.stringify([
          value.agentId,
          value.engine.kind,
          value.engine.id,
          value.engine.availability,
          value.connected,
          value.connectionEpoch,
          value.routeIntent,
        ]);

      function load(action?: StatusAction) {
        if (!active || context.signal.aborted) {
          return;
        }
        if (current.engine.kind === "off" || !current.connected || !current.agentId) {
          request = undefined;
          setRead({ kind: "loading" });
          return;
        }
        if (action && (request?.action === "probe" || request?.action === action.kind)) {
          return;
        }
        const pending = { action: action?.kind };
        request = pending;
        const isCurrent = () => active && request === pending && !context.signal.aborted;
        setRead((previous) =>
          action && previous.kind === "ready"
            ? { kind: "ready", payload: previous.payload, action: action.kind }
            : { kind: "loading", action: action?.kind },
        );
        context
          .request<DoctorMemoryStatusPayload>("doctor.memory.status", {
            agentId: current.agentId,
            ...(action?.kind === "probe" ? { probe: true } : {}),
          })
          .then(
            (payload) => {
              if (isCurrent()) {
                if (action?.kind === "probe") {
                  action.beforeResult(payload);
                }
                request = undefined;
                setRead({ kind: "ready", payload });
              }
            },
            (error: unknown) => {
              if (isCurrent()) {
                if (action?.kind === "probe") {
                  action.beforeResult(null);
                }
                request = undefined;
                setRead({ kind: "error", error });
              }
            },
          );
      }

      function Overview() {
        const t = createTranslator(() => snapshot().locale);
        const MemoryOverview = createMemoryOverview(context, snapshot);
        const status = createMemo((): MemoryOverviewStatus => {
          const selected = snapshot();
          if (!selected.agentId && selected.agentsError) {
            return { kind: "error", message: context.formatError(new Error(selected.agentsError)) };
          }
          if (selected.engine.kind === "off" || !selected.agentId) {
            return { kind: "idle" };
          }
          if (!selected.connected) {
            return {
              kind: "error",
              message: context.formatError(new Error(t("memoryPage.overview.hero.gatewayOffline"))),
            };
          }
          const result = read();
          return result.kind === "ready"
            ? { kind: "ready", payload: result.payload }
            : result.kind === "error"
              ? { kind: "error", message: context.formatError(result.error) }
              : { kind: "loading" };
        });
        const pending = () => {
          const result = read();
          return result.kind === "error" ? undefined : result.action;
        };
        return (
          <MemoryOverview
            agentId={snapshot().agentId}
            engineSelection={snapshot().engine}
            engineDisabled={snapshot().engine.availability === "disabled"}
            status={status()}
            pending={pending()}
            onRefresh={() => {
              if (!active || context.signal.aborted) {
                return;
              }
              if (current.agentId) {
                load({ kind: "refresh" });
              } else {
                context.refreshAgents();
              }
            }}
            onProbeEmbeddings={(beforeResult) => load({ kind: "probe", beforeResult })}
            onNavigate={context.navigate}
          />
        );
      }
      const stop = render(() => <Overview />, container);
      load();
      return {
        update(next) {
          if (!active || context.signal.aborted) {
            return;
          }
          const changedScope = scope(current) !== scope(next);
          void loadMessages(next.locale);
          current = next;
          setSnapshot(next);
          if (changedScope) {
            load();
          }
        },
        dispose() {
          active = false;
          request = undefined;
          stop();
        },
      };
    },
  },
  memoriesView,
];
