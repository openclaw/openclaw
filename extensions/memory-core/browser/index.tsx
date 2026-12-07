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
export const settingsViews: readonly ControlUiSettingsView[] = [
  {
    placement: { section: "memory", panel: "overview" },
    mount(container, context) {
      void loadMessages(context.props.locale);
      let current = context.props;
      let active = true;
      let request: object | undefined;
      const [snapshot, setSnapshot] = createSignal(current, { ownedWrite: true });
      const [read, setRead] = createSignal<
        | { kind: "loading" }
        | { kind: "error"; error: unknown }
        | {
            kind: "ready";
            payload: DoctorMemoryStatusPayload;
            revalidate?: "refresh" | "probe";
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

      function load(revalidate?: "refresh" | "probe") {
        if (!active || context.signal.aborted) {
          return;
        }
        if (current.engine.kind === "off" || !current.connected || !current.agentId) {
          request = undefined;
          setRead({ kind: "loading" });
          return;
        }
        const pending = {};
        request = pending;
        const isCurrent = () => active && request === pending && !context.signal.aborted;
        // A refresh or probe keeps the accepted cards; other reads show the waking state.
        setRead((previous) =>
          revalidate && previous.kind === "ready"
            ? { kind: "ready", payload: previous.payload, revalidate }
            : { kind: "loading" },
        );
        context
          .request<DoctorMemoryStatusPayload>("doctor.memory.status", {
            agentId: current.agentId,
            ...(revalidate === "probe" ? { probe: true } : {}),
          })
          .then(
            (payload) => {
              if (isCurrent()) {
                setRead({ kind: "ready", payload });
              }
            },
            (error: unknown) => {
              if (isCurrent()) {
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
          return result.kind === "ready" ? result.revalidate : undefined;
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
                load(status().kind === "ready" ? "refresh" : undefined);
              } else {
                context.refreshAgents();
              }
            }}
            onProbeEmbeddings={() => load("probe")}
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
