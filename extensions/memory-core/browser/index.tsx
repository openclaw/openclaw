/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type {
  ControlUiSettingsSnapshot,
  ControlUiSettingsView,
  DoctorMemoryStatusPayload,
} from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, Errored, isPending, latest, Loading } from "solid-js";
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
      const [receipt, setReceipt] = createSignal<
        | {
            result: Promise<DoctorMemoryStatusPayload | null>;
            revalidate?: "refresh" | "probe";
            reset: object;
          }
        | undefined
      >(undefined, { ownedWrite: true });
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
          setReceipt(undefined);
          return;
        }
        const pending = {};
        request = pending;
        const result = context
          .request<DoctorMemoryStatusPayload>("doctor.memory.status", {
            agentId: current.agentId,
            ...(revalidate === "probe" ? { probe: true } : {}),
          })
          .then((payload) =>
            active && request === pending && !context.signal.aborted ? payload : null,
          )
          .catch((error: unknown) => {
            if (!active || request !== pending || context.signal.aborted) {
              return null;
            }
            throw error;
          });
        setReceipt((previous) => ({
          result,
          revalidate,
          reset: revalidate && previous ? previous.reset : pending,
        }));
        void result.catch(() => undefined);
      }

      function Overview() {
        const t = createTranslator(() => snapshot().locale);
        const MemoryOverview = createMemoryOverview(context, snapshot);
        // Advance the admitted request and selected scope together before old data settles.
        const payload = createMemo(() => {
          const selected = latest(snapshot);
          if (!selected.agentId && selected.agentsError) {
            throw new Error(selected.agentsError);
          }
          if (selected.engine.kind === "off" || !selected.agentId) {
            return null;
          }
          if (!selected.connected) {
            throw new Error(t("memoryPage.overview.hero.gatewayOffline"));
          }
          return latest(receipt)?.result ?? null;
        });
        // Only a first read, retry or new scope should replace the overview with its fallback.
        const loadingReset = createMemo(() => receipt()?.reset);
        function Presentation(props: {
          status: MemoryOverviewStatus;
          pending?: "refresh" | "probe";
        }) {
          return (
            <MemoryOverview
              agentId={snapshot().agentId}
              engineSelection={snapshot().engine}
              engineDisabled={snapshot().engine.availability === "disabled"}
              status={props.status}
              pending={props.pending}
              onRefresh={() => {
                if (!active || context.signal.aborted) {
                  return;
                }
                if (current.agentId) {
                  load(props.status.kind === "ready" ? "refresh" : undefined);
                } else {
                  context.refreshAgents();
                }
              }}
              onProbeEmbeddings={() => load("probe")}
              onNavigate={context.navigate}
            />
          );
        }
        const status = (): MemoryOverviewStatus => {
          const accepted = latest(receipt)?.revalidate ? latest(payload) : payload();
          return accepted ? { kind: "ready", payload: accepted } : { kind: "idle" };
        };
        return (
          <Loading
            on={latest(loadingReset)}
            fallback={<Presentation status={{ kind: "loading" }} />}
          >
            <Errored
              fallback={(error) => (
                <Presentation status={{ kind: "error", message: context.formatError(error()) }} />
              )}
            >
              <Presentation
                status={status()}
                pending={isPending(payload) ? latest(receipt)?.revalidate : undefined}
              />
            </Errored>
          </Loading>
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
